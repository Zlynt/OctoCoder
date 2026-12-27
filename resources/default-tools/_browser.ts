/// <reference lib="dom" />
// The web browser behind the browser_* tools: a Chromium window (Electron) for each chat. A chat's browser belongs
// to that chat alone (its page, history and tabs), and is closed with it; only the profile is shared.
// It is shown without taking focus, so you can watch what the agent does and sign in to sites yourself.
// Cookies and logins are kept in their own profile ("persist:octocoder-browser"), apart from the app.
//
// The window has a toolbar (the page's address, whether it is loading, and what the agent is doing) above
// the page, and the agent's pointer is drawn on the page: it moves to what it clicks or types into, which
// is outlined, and shows a ripple on each click.

import { app, BrowserWindow, Notification, WebContentsView, nativeTheme, session, type WebContents } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PARTITION = 'persist:octocoder-browser'
/** Longest wait for a page to load before reading it anyway. */
const LOAD_TIMEOUT_MS = 30_000
/** Longest a script in the page may take (a dialog or a busy page can block it). */
const SCRIPT_TIMEOUT_MS = 15_000
/** Height of the bar above the page, and the frame around it (the page is a rounded card inside the window). */
const TOOLBAR_HEIGHT = 52
const FRAME = 8
const CARD_RADIUS = 10
/** The docked browser is a flat panel like the rest of the app: a bar as tall as the chat's header, a 1px border. */
const DOCK_BAR = 48
/** Width of the border between the chat and the docked browser. */
const DOCK_EDGE = 4
const DOCK_BACKGROUND = { light: '#ffffff', dark: '#09090b' }
const IS_MAC = process.platform === 'darwin'
const IS_WINDOWS = process.platform === 'win32'
/** Window colours, matching the toolbar page (light / dark). */
const THEME = {
  light: { frame: '#eceef3', symbols: '#3b3f52' },
  dark: { frame: '#16171d', symbols: '#d7d9e3' }
}
/** How long the pointer takes to glide to its target (matches the CSS transition below). */
export const POINTER_MOVE_MS = 450
const IDLE = 'Waiting for the agent'

/**
 * Where the browser lives: its own window, or docked to the right of the chat in the main window (Settings →
 * "Open the browser"). The rest of this file only talks to this, so both look the same to the tools.
 */
export interface Frame {
  kind: 'window' | 'dock'
  isAlive(): boolean
  setTitle(title: string): void
  /** Makes it visible again (restores a minimized window) without taking focus. */
  reveal(): void
  /** Draws attention (flashes the window / taskbar). */
  flash(on: boolean): void
  focus(): void
  close(): void
  /** Puts a view over the page (it follows the page's bounds), for the page's own dialogs. */
  showOverlay(view: WebContentsView): void
  hideOverlay(): void
}

/** The frame and the page shown in it (below the toolbar). */
export interface Browser {
  frame: Frame
  page: WebContents
}

/**
 * What the app (main process) shares with tools, kept on globalThis like the browser state: the main window, the
 * "open the browser" setting, and a way to tell the chat window how much room the docked browser needs.
 */
interface Host {
  mainWindow?(): BrowserWindow | null
  placement?(): { mode: 'window' | 'side'; width: number }
  dockChanged?(info: { open: boolean }): void
  /** Set by the browser while it is docked: call after the dock's width changed. */
  relayout?: () => void
  /** The chat on screen (set by the app); a docked browser is only shown with its own chat. */
  activeChat?: string
  /** Set by the browser: call after activeChat changed. */
  onActiveChat?: () => void
  /** Set by the browser: closes the browser of a chat (the chat was deleted). */
  closeChat?: (id: string) => void
  /** Set by the browser: opens a local HTML file (already checked by the app) in a chat's browser. */
  openFile?: (chatId: string, chatTitle: string, file: string) => Promise<void>
}
const HOST_KEY = Symbol.for('octocoder.host')
const host = (): Host => ((globalThis as Record<symbol, Host>)[HOST_KEY] ??= {})

interface ToolbarState {
  url: string
  title: string
  loading: boolean
  action: string
  busy: boolean
  favicon: string
  canBack: boolean
  canForward: boolean
  /** Space to leave for the window buttons (macOS: left, Windows: right). */
  platform: string
  /** The person is needed (a human check to complete): shown in amber. */
  attention: boolean
}

const blankToolbar = (): ToolbarState => ({
  url: '',
  title: '',
  loading: false,
  action: IDLE,
  busy: false,
  favicon: '',
  canBack: false,
  canForward: false,
  platform: process.platform,
  attention: false
})

interface BrowserState {
  /** The chat this browser belongs to, and its title (for the window's title). */
  chatId: string
  chatTitle?: string
  frame?: Frame
  /** The toolbar's page (its own window's page, or the docked backdrop). */
  chrome?: WebContents
  page?: WebContents
  toolbar: ToolbarState
  /** Where the agent's pointer is, so it starts there again on the next page. */
  pointer?: { x: number; y: number }
  /** Calls run one at a time. */
  queue: Promise<unknown>
  /** Downloads other than PDFs are cancelled; the last one is reported to the model. */
  lastDownload?: string
  /** A PDF the page gave: saved to a file, so the agent can read it. */
  pdf?: PdfDownload
  /** The saved copy of the PDF on screen. */
  shownPdf?: { url: string; file: string }
  /** Addresses the agent has seen as links or visited: browser_open only opens deep addresses from here. */
  seen?: Set<string>
  /**
   * A security check is on screen: leave the page alone (no dialog overrides, no pointer, no scripts in the
   * page), so nothing we add can stop the check from working for the person completing it.
   */
  handsOff?: boolean
  /** The page's network traffic, recorded as Chrome DevTools does (see the Network log section). */
  net?: NetLog
}

// Kept on globalThis so reloading the tools folder reuses the same window instead of opening another.
const KEY = Symbol.for('octocoder.browser.v3')
const states: Map<string, BrowserState> = ((globalThis as Record<symbol, Map<string, BrowserState>>)[KEY] ??= new Map())
const SESSION_KEY = Symbol.for('octocoder.browser.session')

function stateFor(id: string): BrowserState {
  let st = states.get(id)
  if (!st) states.set(id, (st = { chatId: id, queue: Promise.resolve(), toolbar: blankToolbar() }))
  return st
}

// Which chat a piece of code is working for. Tool calls enter their chat with inChat(); everything the browser
// does later for that chat (timers, promises) keeps it, and event handlers are wrapped with bind(). `state` is
// then always the browser of that chat, so the rest of this file does not have to pass it around.
const chats = new AsyncLocalStorage<string>()
const state: BrowserState = new Proxy({} as BrowserState, {
  get: (_t, key) => (stateFor(chats.getStore() ?? '') as unknown as Record<string | symbol, unknown>)[key],
  set: (_t, key, value) => {
    ;(stateFor(chats.getStore() ?? '') as unknown as Record<string | symbol, unknown>)[key] = value
    return true
  }
})

/** Runs `fn` for a chat: its browser is the one the browser_* functions use meanwhile. */
export function inChat<T>(chatId: string, chatTitle: string | undefined, fn: () => T): T {
  const st = stateFor(chatId)
  if (chatTitle) st.chatTitle = chatTitle
  return chats.run(chatId, fn)
}

/** `fn` for event handlers: it runs for the chat that was current when it was wrapped. */
function bind<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const id = chats.getStore() ?? ''
  return (...args) => chats.run(id, () => fn(...args))
}

/** Runs `fn` after any browser call already in progress; the toolbar says the agent is idle afterwards. */
export function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = async () => {
    try {
      return await fn()
    } finally {
      activity(IDLE, false)
    }
  }
  const next = state.queue.then(run, run)
  state.queue = next.catch(() => {})
  return next
}

/** The browser's own session (its cookies, cache and logins), set up on first use. Works with the window closed. */
export function browserSession(): Electron.Session {
  setUpSession()
  return session.fromPartition(PARTITION)
}

function setUpSession(): void {
  const done = globalThis as Record<symbol, boolean>
  if (done[SESSION_KEY]) return
  const ses = session.fromPartition(PARTITION)
  // The user agent is left as it is (it names Electron and OctoCoder). Claiming to be Chrome while everything
  // else says Electron makes bot checks like Cloudflare's fail for good, even for a person.
  // No camera, microphone, location or notifications for pages the agent opens.
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.on('will-download', (_e, item, wc) => {
    // Reported to the chat whose page it came from.
    const st = [...states.values()].find((s) => s.page === wc)
    const name = basename(item.getFilename()) || 'document.pdf'
    if (st && (item.getMimeType() === 'application/pdf' || /\.pdf$/i.test(name))) return savePdf(st, item, name)
    if (st) st.lastDownload = `${item.getFilename()} (${item.getURL()})`
    item.cancel()
  })
  done[SESSION_KEY] = true
}

/** Silences alert/confirm/prompt, which would block every script until someone clicks them. */
const SILENCE_DIALOGS = `(() => {
  if (window.__octoDialogs) return
  window.__octoDialogs = []
  window.alert = (m) => { window.__octoDialogs.push('alert: ' + m) }
  window.confirm = (m) => { window.__octoDialogs.push('confirm (answered OK): ' + m); return true }
  window.prompt = (m) => { window.__octoDialogs.push('prompt (no answer): ' + m); return null }
})()`

// Styles of the agent's pointer. Injected with insertCSS, which the page's Content Security Policy cannot block.
// Coral like the OctoCoder octopus, with a navy label.
const POINTER_CSS = `
#__octo_agent_pointer{all:initial!important;position:fixed!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;pointer-events:none!important;z-index:2147483647!important}
#__octo_agent_pointer .octo-agent-cursor{all:initial;position:fixed;left:0;top:0;width:28px;height:28px;margin:-3px 0 0 -4px;overflow:visible;pointer-events:none;transition:transform ${POINTER_MOVE_MS}ms cubic-bezier(.22,.9,.3,1);filter:drop-shadow(0 2px 3px rgba(20,26,61,.35)) drop-shadow(0 0 6px rgba(242,100,138,.35))}
#__octo_agent_pointer .octo-agent-cursor path{stroke:#fff;stroke-width:1.75px;stroke-linejoin:round}
#__octo_agent_pointer .octo-agent-label{all:initial;position:fixed;left:0;top:0;display:flex;align-items:center;gap:7px;max-width:360px;padding:5px 12px 5px 9px;border-radius:999px;background:rgba(20,26,61,.92);backdrop-filter:blur(8px);box-shadow:0 6px 20px rgba(20,26,61,.28),0 0 0 1px rgba(255,255,255,.12) inset;color:#fff;font:600 12px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;letter-spacing:.01em;white-space:nowrap;opacity:0;pointer-events:none;transition:transform ${POINTER_MOVE_MS}ms cubic-bezier(.22,.9,.3,1),opacity .2s}
#__octo_agent_pointer .octo-agent-label::before{content:"";flex:none;width:7px;height:7px;border-radius:50%;background:linear-gradient(#ff8fab,#e2466f);box-shadow:0 0 0 3px rgba(242,100,138,.25)}
#__octo_agent_pointer .octo-agent-text{all:initial;font:inherit;color:inherit;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#__octo_agent_pointer .octo-agent-box{all:initial;position:fixed;box-sizing:border-box;border:2px solid #f2648a;border-radius:8px;background:rgba(255,143,171,.10);box-shadow:0 0 0 4px rgba(242,100,138,.16),0 0 18px rgba(242,100,138,.25);opacity:0;pointer-events:none;transition:opacity .25s,left .3s cubic-bezier(.22,.9,.3,1),top .3s cubic-bezier(.22,.9,.3,1),width .3s,height .3s}
#__octo_agent_pointer .octo-agent-ripple{all:initial;position:fixed;width:18px;height:18px;margin:-9px 0 0 -9px;box-sizing:border-box;border-radius:50%;border:2.5px solid #f2648a;pointer-events:none;animation:octo-agent-ripple .7s cubic-bezier(.2,.7,.3,1) forwards}
#__octo_agent_pointer .octo-agent-ripple.inner{width:10px;height:10px;margin:-5px 0 0 -5px;border:none;background:rgba(242,100,138,.55);animation-duration:.45s}
@keyframes octo-agent-ripple{from{transform:scale(.4);opacity:1}to{transform:scale(3.4);opacity:0}}
`

/** A small, still octopus for the toolbar (the app's mascot). */
const OCTOPUS_SVG = `<svg viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="ob" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff8fab"/><stop offset="1" stop-color="#e2466f"/></linearGradient></defs><g fill="#e2466f"><path d="M17 36c-4 7-9 10-12 9 3 3 10 1 15-6z"/><path d="M24 39c-2 8-5 13-9 14 4 2 10-3 12-12z"/><path d="M31 40c0 8-1 14-4 17 5 0 8-7 7-16z"/><path d="M37 40c1 8 3 14 7 16 0-5-2-10-3-16z"/><path d="M42 39c3 7 7 11 11 11-3-3-6-7-8-12z"/><path d="M47 36c4 6 9 8 12 7-4-2-7-5-9-9z"/></g><ellipse cx="32" cy="26" rx="18" ry="17" fill="url(#ob)"/><ellipse cx="26" cy="28" rx="4.2" ry="5" fill="#fff"/><ellipse cx="38" cy="28" rx="4.2" ry="5" fill="#fff"/><circle cx="26.8" cy="29" r="2.5" fill="#141a3d"/><circle cx="38.8" cy="29" r="2.5" fill="#141a3d"/><path d="M29 35q3 2.5 6 0" fill="none" stroke="#141a3d" stroke-width="1.4" stroke-linecap="round"/></svg>`

// The window around the page: toolbar on top, and a frame in which the page sits as a rounded card. It is
// our own page, so it may use inline styles and scripts. Buttons and the address bar send commands to the
// main process as tagged console messages (see the console-message handler in browser()).
const CHROME_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
:root{color-scheme:light dark;--frame:${THEME.light.frame};--fg:#141a3d;--muted:#6b7086;--pill:#ffffff;--pill-border:rgba(20,26,61,.10);--hover:rgba(20,26,61,.07);--card-shadow:0 1px 2px rgba(20,26,61,.08),0 8px 28px rgba(20,26,61,.10);--coral:#f2648a;--blue:#5b7cff;--focus:rgba(91,124,255,.45)}
@media (prefers-color-scheme:dark){:root{--frame:${THEME.dark.frame};--fg:#eef0f7;--muted:#9a9eb3;--pill:#23252f;--pill-border:rgba(255,255,255,.08);--hover:rgba(255,255,255,.08);--card-shadow:0 0 0 1px rgba(255,255,255,.06),0 10px 30px rgba(0,0,0,.45)}}
*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden;background:var(--frame);color:var(--fg);font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;user-select:none;cursor:default}
.bar{position:absolute;left:0;right:0;top:0;height:${TOOLBAR_HEIGHT}px;display:flex;align-items:center;gap:6px;padding:0 ${FRAME + 2}px;-webkit-app-region:drag}
body.darwin .bar{padding-left:84px}
body.win32 .bar{padding-right:150px}
body.docked .bar{-webkit-app-region:no-drag}
#dock-close{display:none}body.docked #dock-close{display:grid}
/* Not draggable, so clicks reach them (buttons set this again after all:unset, which would clear it). */
button,.addr,.agent{-webkit-app-region:no-drag}
.nav{display:flex;gap:2px}
button{all:unset;-webkit-app-region:no-drag;display:grid;place-items:center;width:30px;height:30px;border-radius:8px;color:var(--fg);opacity:.8;transition:background .15s,opacity .15s}
button:hover:not(:disabled){background:var(--hover);opacity:1}
button:active:not(:disabled){transform:scale(.94)}
button:disabled{opacity:.28}
button svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.addr{position:relative;flex:1;min-width:0;height:34px;margin:0 4px;display:flex;align-items:center;gap:8px;padding:0 12px;border-radius:10px;background:var(--pill);box-shadow:0 0 0 1px var(--pill-border),0 1px 2px rgba(20,26,61,.06);overflow:hidden;cursor:text;transition:box-shadow .15s}
.addr:hover{box-shadow:0 0 0 1px var(--pill-border),0 0 0 4px var(--hover)}
.addr.editing{box-shadow:0 0 0 2px var(--focus)}
.fav{flex:none;width:16px;height:16px;display:grid;place-items:center;color:var(--muted)}
.fav img{width:16px;height:16px;border-radius:3px}
.fav svg{width:14px;height:14px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px}
.host{font-weight:600}.rest{color:var(--muted)}
.placeholder{color:var(--muted)}
.tag{flex:none;font-size:11px;font-weight:600;color:#dc2626;background:rgba(220,38,38,.1);padding:2px 7px;border-radius:6px}
input{all:unset;flex:1;min-width:0;font:inherit;color:var(--fg);user-select:text;cursor:text}
.addr .shimmer{position:absolute;left:0;right:0;bottom:0;height:2px;opacity:0;transition:opacity .2s;overflow:hidden}
.addr .shimmer::after{content:"";position:absolute;top:0;width:35%;height:100%;border-radius:2px;background:linear-gradient(90deg,transparent,var(--coral),var(--blue),transparent);animation:shimmer 1.15s ease-in-out infinite}
.loading .shimmer{opacity:1}
@keyframes shimmer{from{left:-35%}to{left:100%}}
.agent{flex:none;max-width:42%;height:34px;display:flex;align-items:center;gap:8px;padding:0 14px 0 6px;border-radius:999px;color:var(--muted);transition:background .25s,color .25s,box-shadow .25s}
.agent .octo{flex:none;width:26px;height:26px;display:grid;place-items:center;border-radius:50%;transition:transform .3s}
.agent .octo svg{width:24px;height:24px}
.agent .action{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.agent.busy{color:var(--fg);background:linear-gradient(90deg,rgba(255,143,171,.20),rgba(91,124,255,.14));box-shadow:0 0 0 1px rgba(242,100,138,.28)}
.agent.busy .action{font-weight:600}
.agent.busy .octo{animation:bob 1.2s ease-in-out infinite}
.agent.attention{color:#92400e;background:linear-gradient(90deg,rgba(251,191,36,.30),rgba(245,158,11,.18));box-shadow:0 0 0 1px rgba(245,158,11,.55);animation:nudge 1.6s ease-in-out infinite}
@media (prefers-color-scheme:dark){.agent.attention{color:#fcd34d}}
@keyframes nudge{50%{box-shadow:0 0 0 1px rgba(245,158,11,.55),0 0 0 5px rgba(245,158,11,.18)}}
@keyframes bob{50%{transform:translateY(-2px) rotate(-4deg)}}
.card{position:absolute;left:${FRAME}px;right:${FRAME}px;top:${TOOLBAR_HEIGHT}px;bottom:${FRAME}px;border-radius:${CARD_RADIUS}px;box-shadow:var(--card-shadow);background:#fff}
@property --angle{syntax:"<angle>";initial-value:0deg;inherits:false}
.glow{position:absolute;left:${FRAME - 3}px;right:${FRAME - 3}px;top:${TOOLBAR_HEIGHT - 3}px;bottom:${FRAME - 3}px;border-radius:${CARD_RADIUS + 3}px;padding:3px;opacity:0;transition:opacity .4s;background:conic-gradient(from var(--angle),#ff8fab,#5b7cff,#f2648a,#7c9bff,#ff8fab);animation:spin 3.5s linear infinite;filter:drop-shadow(0 0 8px rgba(242,100,138,.45))}
body.busy .glow{opacity:1}
body.attention .glow{opacity:1;background:conic-gradient(from var(--angle),#fbbf24,#f59e0b,#fde68a,#f59e0b,#fbbf24);filter:drop-shadow(0 0 10px rgba(245,158,11,.55))}
@keyframes spin{to{--angle:360deg}}
@media (prefers-reduced-motion:reduce){.glow,.agent.busy .octo,.addr .shimmer::after{animation:none}}
/* Docked next to the chat: the app's own look (flat panel, 1px borders, muted chips) instead of a floating card. */
body.docked{--frame:#fff;--fg:oklch(.141 .005 285.823);--muted:oklch(.552 .016 285.938);--pill:oklch(.967 .001 286.375);--hover:oklch(.967 .001 286.375);--line:oklch(.92 .004 286.32);--edge:oklch(.87 .005 286.32);--ring:oklch(.705 .015 286.067)}
@media (prefers-color-scheme:dark){body.docked{--frame:#09090b;--fg:oklch(.985 0 0);--muted:oklch(.705 .015 286.067);--pill:oklch(.274 .006 286.033);--hover:oklch(.274 .006 286.033);--line:rgba(255,255,255,.1);--edge:rgba(255,255,255,.18);--ring:oklch(.552 .016 285.938)}}
body.docked::before{content:"";position:absolute;left:0;top:0;bottom:0;width:${DOCK_EDGE}px;background:var(--edge)}
body.docked .bar{height:${DOCK_BAR}px;padding:0 10px 0 12px;gap:2px;border-bottom:1px solid var(--line);left:${DOCK_EDGE}px}
body.docked button{width:28px;height:28px;border-radius:6px;color:var(--muted);opacity:1}
body.docked button:hover:not(:disabled){background:var(--hover);color:var(--fg)}
body.docked button:disabled{opacity:.4}
body.docked button svg{width:15px;height:15px}
body.docked .addr{height:28px;margin:0 6px;padding:0 10px;gap:6px;border-radius:6px;background:var(--pill);box-shadow:none}
body.docked .addr:hover{box-shadow:none}
body.docked .addr.editing{box-shadow:0 0 0 2px var(--ring)}
body.docked .text,body.docked input{font-size:12px}
body.docked .host{font-weight:500}
body.docked .tag{font-size:10px;padding:1px 6px}
body.docked .agent{height:28px;max-width:40%;gap:6px;padding:0 8px 0 4px;border-radius:6px;font-size:12px}
body.docked .agent .octo,body.docked .agent .octo svg{width:20px;height:20px}
body.docked .agent:not(.busy):not(.attention){padding-right:4px}
body.docked .agent:not(.busy):not(.attention) .action{display:none}
body.docked .agent.busy{background:var(--pill);box-shadow:none}
body.docked .card,body.docked .glow{display:none}
body.docked .bar::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;opacity:0;transition:opacity .3s;background:linear-gradient(90deg,transparent,var(--coral),var(--blue),transparent) 0 0/40% 100% no-repeat;animation:sweep 1.4s ease-in-out infinite}
body.docked.busy .bar::after{opacity:1}
body.docked.attention .bar::after{opacity:1;background:linear-gradient(90deg,transparent,#f59e0b,transparent) 0 0/40% 100% no-repeat}
@keyframes sweep{from{background-position:-40% 0}to{background-position:140% 0}}
@media (prefers-reduced-motion:reduce){body.docked .bar::after{animation:none;background-size:100% 100%}}
</style></head><body class="${process.platform}">
<div class="bar">
  <div class="nav">
    <button id="back" title="Back"><svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg></button>
    <button id="forward" title="Forward"><svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg></button>
    <button id="reload" title="Reload"><svg viewBox="0 0 24 24" id="reload-icon"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button>
  </div>
  <div class="addr" id="addr" title="">
    <span class="fav" id="fav"></span>
    <span class="text" id="text"></span>
    <input id="input" spellcheck="false" style="display:none" placeholder="Search or enter address">
    <span class="tag" id="insecure" style="display:none">Not secure</span>
    <span class="shimmer"></span>
  </div>
  <div class="agent" id="agent" title="What the agent is doing"><span class="octo">${OCTOPUS_SVG}</span><span class="action" id="action"></span></div>
  <button id="dock-close" title="Close the browser"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
</div>
<div class="glow"></div><div class="card"></div>
<script>
const $ = (id) => document.getElementById(id)
const send = (cmd, arg = '') => console.info('__octo_browser_command__' + JSON.stringify({ cmd, arg }))
const LOCK = '<svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
const GLOBE = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>'
const STOP = '<path d="M6 6l12 12M18 6L6 18"/>'
const RELOAD = '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>'
let state = {}
let editing = false
$('back').onclick = () => send('back')
$('dock-close').onclick = () => send('close')
$('forward').onclick = () => send('forward')
$('reload').onclick = () => send(state.loading ? 'stop' : 'reload')
$('addr').onclick = () => {
  if (editing) return
  editing = true
  $('addr').classList.add('editing')
  $('text').style.display = 'none'
  $('input').style.display = ''
  $('input').value = state.url && state.url !== 'about:blank' ? state.url : ''
  $('input').focus()
  $('input').select()
}
const stopEditing = () => {
  editing = false
  $('addr').classList.remove('editing')
  $('input').style.display = 'none'
  $('text').style.display = ''
}
$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && $('input').value.trim()) { send('go', $('input').value.trim()); $('input').blur() }
  else if (e.key === 'Escape') $('input').blur()
}
$('input').onblur = stopEditing
window.render = (s) => {
  state = s
  let host = '', rest = '', secure = true, web = false
  try {
    const u = new URL(s.url)
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      web = true
      host = u.host.replace(/^www\./, '')
      rest = (u.pathname === '/' ? '' : u.pathname) + u.search + u.hash
      secure = u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)
    }
  } catch {}
  const text = $('text')
  text.replaceChildren()
  if (web) {
    const h = document.createElement('span'); h.className = 'host'; h.textContent = host
    const r = document.createElement('span'); r.className = 'rest'; r.textContent = rest
    text.append(h, r)
  } else {
    const p = document.createElement('span'); p.className = 'placeholder'; p.textContent = 'Search or enter address'
    text.append(p)
  }
  const fav = $('fav')
  if (web && s.favicon) {
    if (fav.dataset.src !== s.favicon) {
      const img = new Image(); img.src = s.favicon; img.onerror = () => { fav.innerHTML = secure ? LOCK : GLOBE }
      fav.replaceChildren(img); fav.dataset.src = s.favicon
    }
  } else { fav.innerHTML = web && secure ? LOCK : GLOBE; fav.dataset.src = '' }
  $('insecure').style.display = web && !secure ? '' : 'none'
  $('addr').title = (s.title ? s.title + '\\n' : '') + (web ? s.url : '')
  $('addr').classList.toggle('loading', !!s.loading)
  $('back').disabled = !s.canBack
  $('forward').disabled = !s.canForward
  $('reload').title = s.loading ? 'Stop' : 'Reload'
  $('reload-icon').innerHTML = s.loading ? STOP : RELOAD
  $('agent').classList.toggle('busy', !!s.busy && !s.attention)
  $('agent').classList.toggle('attention', !!s.attention)
  document.body.classList.toggle('attention', !!s.attention)
  document.body.classList.toggle('busy', !!s.busy)
  $('action').textContent = s.action
  document.title = s.title || 'OctoCoder Browser'
}
</script></body></html>`

function renderToolbar(): void {
  const frame = state.frame
  const chrome = state.chrome
  if (!frame || !frame.isAlive() || !chrome || chrome.isDestroyed()) return
  const app = state.chatTitle ? `OctoCoder Browser · ${state.chatTitle}` : 'OctoCoder Browser'
  frame.setTitle(state.toolbar.title ? `${state.toolbar.title} · ${app}` : app)
  void chrome.executeJavaScript(`window.render && window.render(${JSON.stringify(state.toolbar)})`).catch(() => {})
}

/** Shows in the toolbar what the agent is doing ("Clicking “Sign in”"); busy=false when it is done. */
export function activity(action: string, busy = true, attention = false): void {
  state.toolbar.action = action
  state.toolbar.busy = busy
  state.toolbar.attention = attention
  renderToolbar()
}

// ---------------------------------------------------------------------------
// Bot checks ("Just a moment…", "Verify you are human")
//
// Automatic checks pass by themselves in a real browser after a few seconds: wait for them. Checks that need a
// person (a checkbox, a puzzle) are handed to the user: the agent never tries to solve or get around them.

/** How long a check that usually passes by itself gets before the user is asked. */
const SELF_SOLVING_WAIT_MS = 20_000
/** How long to wait for the user to complete a check. */
const USER_WAIT_MS = 3 * 60_000

export interface Challenge {
  /** "check": a security check that may pass by itself or need a person. "blocked": the site refuses this browser. */
  kind: 'check' | 'blocked'
  vendor: string
  /** Usually passes by itself (Cloudflare's "Just a moment…", DDoS-Guard). */
  selfSolving: boolean
}

/** Runs in the page: is this a bot check (and whose), or a "you have been blocked" page? */
export function detectChallenge(): Challenge | null {
  const title = document.title.toLowerCase()
  const text = (document.body?.innerText ?? '').slice(0, 4000).toLowerCase()
  const allFrames = Array.from(document.querySelectorAll('iframe'))
  // Only widgets a person can see and click count: an invisible reCAPTCHA badge on a normal page does not.
  const shownFrames = allFrames
    .filter((f) => {
      const r = f.getBoundingClientRect()
      return (
        r.width >= 60 &&
        r.height >= 40 &&
        !/size=invisible/.test(f.src) &&
        f.checkVisibility?.({
          checkOpacity: true,
          checkVisibilityCSS: true
        } as never) !== false
      )
    })
    .map((f) => f.src || '')
  const frame = (re: RegExp) => shownFrames.some((src) => re.test(src))
  const anyFrame = (re: RegExp) => allFrames.some((f) => re.test(f.src || ''))
  /** Check pages are short; an article that merely talks about security checks is not one. */
  const short = text.length < 2500
  // Cloudflare's own check page, recognised in any language by its markup: the script that runs the check
  // (not just any "challenge-platform" script: Cloudflare adds one to ordinary pages too), the
  // _cf_chl_opt settings (read from the page's script text, as this may run where the page's globals are not
  // visible) and the "Performance and security by Cloudflare" link.
  const cloudflareCheck =
    !!document.querySelector(
      '#challenge-form, #challenge-running, #cf-challenge-running, script[src*="/cdn-cgi/challenge-platform/"][src*="/orchestrate/"], form[action*="__cf_chl"], a[href*="utm_source=challenge"]'
    ) || Array.from(document.scripts).some((el) => !el.src && el.text.includes('_cf_chl_opt'))
  const cloudflare =
    cloudflareCheck ||
    title.includes('cloudflare') ||
    text.includes('cloudflare') ||
    '_cf_chl_opt' in window ||
    !!document.querySelector('#challenge-form, #challenge-running, #cf-challenge-running')
  if (
    /sorry, you have been blocked|error 1020|error code: 1020|you are unable to access|access denied/.test(text) &&
    cloudflare
  )
    return { kind: 'blocked', vendor: 'Cloudflare', selfSolving: false }
  const cues =
    /just a moment|checking (your|if the site connection|the site connection)|verif(y|ying) (that )?you are (a )?human|are you a robot|not a robot|security check|unusual traffic|press (&|and) hold|confirm you are human|ddos protection|attention required|one more step|please complete the security check|enable javascript and cookies to continue/.test(
      `${title} ${text}`
    )
  if (cloudflare && short && (cues || cloudflareCheck || anyFrame(/challenges\.cloudflare\.com/)))
    return { kind: 'check', vendor: 'Cloudflare', selfSolving: true }
  if (short && /ddos-guard/.test(`${title} ${text}`)) return { kind: 'check', vendor: 'DDoS-Guard', selfSolving: true }
  if (!cues || !short) return null
  if (frame(/challenges\.cloudflare\.com/)) return { kind: 'check', vendor: 'Cloudflare Turnstile', selfSolving: true }
  if (frame(/captcha-delivery\.com/)) return { kind: 'check', vendor: 'DataDome', selfSolving: false }
  if (document.querySelector('#px-captcha') || frame(/px-cloud|perimeterx|px-cdn/))
    return { kind: 'check', vendor: 'PerimeterX', selfSolving: false }
  if (frame(/hcaptcha\.com/)) return { kind: 'check', vendor: 'hCaptcha', selfSolving: false }
  if (frame(/google\.com\/recaptcha|recaptcha\.net/)) return { kind: 'check', vendor: 'reCAPTCHA', selfSolving: false }
  if (frame(/arkoselabs|funcaptcha/)) return { kind: 'check', vendor: 'Arkose', selfSolving: false }
  // A page that only says "checking your browser": give it time.
  if (text.length < 1500 && /just a moment|checking (your|the site)|one more step/.test(`${title} ${text}`))
    return { kind: 'check', vendor: 'the site', selfSolving: true }
  return null
}

/** A separate script world: it sees the page's elements but the page cannot see it, and it changes nothing. */
const WATCH_WORLD = 7301

async function currentChallenge(page: WebContents, signal: AbortSignal): Promise<Challenge | null | 'unknown'> {
  try {
    if (page.isLoading()) return 'unknown'
    const code = `(${detectChallenge.toString()})()`
    return await withTimeout(
      page.executeJavaScriptInIsolatedWorld(WATCH_WORLD, [{ code }]),
      10_000,
      signal,
      'Checking the page'
    )
  } catch {
    return 'unknown' // the page is navigating (a passed check reloads it)
  }
}

/**
 * If the page is a bot check, waits for it to pass by itself, then asks the user to complete it. Returns a note
 * for the agent about what happened ('' when there was no check).
 */
export async function passChallenge(page: WebContents, signal: AbortSignal): Promise<string> {
  let found = await currentChallenge(page, signal)
  // Still loading (a check page often reloads itself): look again for a few seconds before deciding.
  for (let i = 0; found === 'unknown' && i < 10 && !signal.aborted; i++) {
    await sleep(400, signal)
    found = await currentChallenge(page, signal)
  }
  if (!found || found === 'unknown') return ''
  const first: Challenge = found
  const host = (() => {
    try {
      return new URL(page.getURL()).host
    } catch {
      return 'The site'
    }
  })()
  if (first.kind === 'blocked')
    return `Note: ${first.vendor} has blocked this browser from ${host}. Waiting or retrying will not help. Do not try to get around it: use another source, or tell the user.`

  const started = Date.now()
  const seconds = () => Math.round((Date.now() - started) / 1000)
  /** Polls until the check is gone (true) or the time is up / the user pressed Stop (false). */
  const waitUntilPassed = async (ms: number): Promise<boolean> => {
    const until = Date.now() + ms
    let clearInARow = 0
    while (Date.now() < until && !signal.aborted) {
      await sleep(700, signal)
      const now = await currentChallenge(page, signal)
      // Twice in a row with no check, so a reload between two checks does not count as passing.
      clearInARow = now === null ? clearInARow + 1 : 0
      if (clearInARow >= 2) {
        await settle(page, signal, 100)
        return true
      }
    }
    return false
  }

  // Hands off from here on: reload the check without anything of ours in the page (the dialog overrides and the
  // pointer were added when it loaded), and only watch it from outside.
  state.handsOff = true
  activity(`Waiting for ${first.vendor}'s security check`)
  page.reload()
  await settle(page, signal, 300)
  try {
    return await waitForPerson()
  } finally {
    // Back to normal: the agent's tools work on the page again.
    state.handsOff = false
    if (!page.isDestroyed() && !page.isLoading()) prepare(page)
  }

  async function waitForPerson(): Promise<string> {
    if (await waitUntilPassed(first.selfSolving ? SELF_SOLVING_WAIT_MS : 3000))
      return `Note: ${host} showed a ${first.vendor} security check; it passed by itself after ${seconds()} s.`
    if (signal.aborted) return ''

    // A person is needed: say so in the window, make it flash, and send a notification.
    const frame = state.frame
    activity(`Needs you: ${first.vendor} security check, complete it in the page`, true, true)
    if (frame?.isAlive()) {
      frame.reveal()
      frame.flash(true)
    }
    let notice: Notification | undefined
    if (Notification.isSupported()) {
      notice = new Notification({
        title: 'The browser needs you',
        body: `${host} wants to check that a person is there (${first.vendor}). Complete the check in the OctoCoder browser so the agent can continue.`
      })
      notice.on('click', () => {
        if (frame?.isAlive()) frame.focus()
      })
      notice.show()
    }
    try {
      const passed = await waitUntilPassed(USER_WAIT_MS)
      if (passed) return `Note: ${host} showed a ${first.vendor} human check; it was completed after ${seconds()} s.`
      if (signal.aborted) return ''
      return `Note: this page is a ${first.vendor} human check that was not completed within ${Math.round(USER_WAIT_MS / 60_000)} minutes. Do not try to solve or get around it yourself. Ask the user to complete it in the browser window and then call browser_read, or use another source.`
    } finally {
      notice?.close()
      if (frame?.isAlive()) frame.flash(false)
      activity('Reading the page')
    }
  }
}

/** Prefix of the console messages the toolbar sends its commands with. */
const COMMAND_TAG = '__octo_browser_command__'

/** What the user typed in the address bar: an address, or else a web search. */
function addressOrSearch(text: string): string {
  const t = text.trim()
  if (/^https?:\/\//i.test(t)) return t
  if (!/\s/.test(t) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(t)) return `https://${t}`
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(t)) return `http://${t}`
  return `https://duckduckgo.com/?q=${encodeURIComponent(t)}`
}

// ---- The page's own dialogs (alert, confirm, prompt) -------------------------------------------------------------
// Chromium would show them as native dialogs titled with the app's name. Instead a preload replaces the three
// functions before the page's scripts run; each call waits (the page is blocked, as with a native dialog) while
// a dialog is drawn over the page, inside the browser. Nobody answering for a few seconds picks the default, so an
// unattended agent is not stuck.

const DIALOG_CHANNEL = 'octo-browser-dialog'
const DIALOG_TAG = '__octo_browser_dialog__'
/** How long a dialog waits for the person before taking its default answer. */
const DIALOG_WAIT_MS = 6000

interface DialogRequest {
  type: 'enabled' | 'alert' | 'confirm' | 'prompt'
  message: string
  def?: string
}

/** What a dialog answers when nobody does: the same answers the agent has always got. */
function dialogDefault(req: DialogRequest): boolean | null {
  return req.type === 'confirm' ? true : null
}

const DIALOG_PRELOAD = `
const { contextBridge, ipcRenderer } = require('electron')
const CHANNEL = ${JSON.stringify(DIALOG_CHANNEL)}
let enabled = false
try { enabled = ipcRenderer.sendSync(CHANNEL, { type: 'enabled', message: '' }) === true } catch (e) {}
if (enabled) {
  const ask = (type, message, def) => {
    try {
      return ipcRenderer.sendSync(CHANNEL, { type, message: String(message == null ? '' : message), def: def == null ? '' : String(def) })
    } catch (e) { return null }
  }
  contextBridge.executeInMainWorld({
    func: (ask) => {
      const log = window.__octoDialogs || (window.__octoDialogs = [])
      const clip = (m) => String(m == null ? '' : m)
      window.alert = (m) => { log.push('alert: ' + clip(m)); ask('alert', m) }
      window.confirm = (m) => {
        const ok = ask('confirm', m) !== false
        log.push('confirm (' + (ok ? 'OK' : 'cancelled') + '): ' + clip(m))
        return ok
      }
      window.prompt = (m, d) => {
        const r = ask('prompt', m, d)
        log.push('prompt (' + (typeof r === 'string' ? 'answered' : 'cancelled') + '): ' + clip(m))
        return typeof r === 'string' ? r : null
      }
    },
    args: [ask]
  })
}
`

/** The preload's file (a preload has to be a file); rewritten when the code changes. */
function dialogPreloadPath(): string {
  const file = join(app.getPath('userData'), 'browser-dialogs-preload.js')
  try {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== DIALOG_PRELOAD) writeFileSync(file, DIALOG_PRELOAD)
  } catch {
    // unwritable: the page then falls back to SILENCE_DIALOGS
  }
  return file
}

const DIALOG_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1c1e2b;--mut:#6b6f85;--line:#e1e3ec;--accent:#f2648a;--accent-fg:#fff;--field:#f4f5f9}
@media (prefers-color-scheme:dark){:root{--bg:#23242d;--fg:#e8e9f1;--mut:#9a9eb3;--line:#363845;--field:#1b1c23}}
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:transparent;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;color:var(--fg);-webkit-user-select:none;user-select:none}
.scrim{position:fixed;inset:0;background:rgba(15,17,28,.38);display:flex;align-items:flex-start;justify-content:center;padding-top:14vh}
.card{width:min(420px,calc(100% - 32px));background:var(--bg);border:1px solid var(--line);border-radius:12px;box-shadow:0 18px 50px rgba(10,12,28,.35);overflow:hidden;animation:in .14s ease-out}
@keyframes in{from{opacity:0;transform:translateY(-6px) scale(.98)}to{opacity:1;transform:none}}
.body{padding:16px 18px 6px}
.title{font-weight:600;font-size:13px;margin-bottom:8px;display:flex;align-items:center;gap:7px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--accent)}
.msg{white-space:pre-wrap;word-break:break-word;max-height:38vh;overflow:auto;user-select:text;-webkit-user-select:text}
input{width:100%;margin-top:12px;padding:7px 9px;border:1px solid var(--line);border-radius:7px;background:var(--field);color:var(--fg);font:inherit;outline:none;user-select:text;-webkit-user-select:text}
input:focus{border-color:var(--accent)}
.row{display:flex;justify-content:flex-end;gap:8px;padding:12px 18px 14px}
button{font:inherit;font-weight:500;padding:6px 16px;border-radius:7px;border:1px solid var(--line);background:var(--field);color:var(--fg);cursor:pointer}
button.ok{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.bar{height:2px;background:var(--line)}
.bar i{display:block;height:100%;width:100%;background:var(--accent);transform-origin:left;animation:run var(--ms) linear forwards}
.bar.hold i{animation:none;opacity:0}
@keyframes run{to{transform:scaleX(0)}}
</style></head><body><div class="scrim"><div class="card" role="alertdialog" aria-modal="true">
<div class="body"><div class="title"><span class="dot"></span><span id="host"></span></div><div class="msg" id="msg"></div><input id="in" hidden spellcheck="false"></div>
<div class="row"><button id="no">Cancel</button><button id="yes" class="ok">OK</button></div>
<div class="bar" id="bar"><i></i></div></div></div><script>
const TAG=${JSON.stringify(DIALOG_TAG)}
const $=(id)=>document.getElementById(id)
const send=(m)=>console.log(TAG+JSON.stringify(m))
let type='alert'
function render(r){
  type=r.type
  $('host').textContent=r.host?r.host+' says':'This page says'
  $('msg').textContent=r.message
  $('no').hidden=type==='alert'
  const input=$('in')
  input.hidden=type!=='prompt'
  input.value=r.def||''
  document.documentElement.style.setProperty('--ms',r.ms+'ms')
  $('bar').firstChild.style.animationDuration=r.ms+'ms'
  ;(type==='prompt'?input:$('yes')).focus()
  if(type==='prompt')input.select()
}
const answer=(ok)=>send({ok,value:type==='prompt'&&ok?$('in').value:null})
$('yes').onclick=()=>answer(true)
$('no').onclick=()=>answer(false)
$('in').oninput=()=>{$('bar').classList.add('hold');send({hold:true})}
document.addEventListener('keydown',(e)=>{
  if(e.key==='Escape'){e.preventDefault();answer(type==='alert')}
  else if(e.key==='Enter'&&e.target.tagName!=='BUTTON'){e.preventDefault();answer(true)}
  else{$('bar').classList.add('hold');send({hold:true})}
})
</script></body></html>`

let dialogQueue: Promise<unknown> = Promise.resolve()

/** Shows the page's dialog over the page and resolves with what the person answered (or the default). */
function askInBrowser(frame: Frame, page: WebContents, req: DialogRequest): Promise<boolean | string | null> {
  const run = () => showDialog(frame, page, req)
  const next = dialogQueue.then(run, run)
  dialogQueue = next.catch(() => {})
  return next
}

async function showDialog(frame: Frame, page: WebContents, req: DialogRequest): Promise<boolean | string | null> {
  const fallback = dialogDefault(req)
  if (!frame.isAlive() || page.isDestroyed()) return fallback
  let host = ''
  try {
    host = new URL(page.getURL()).host
  } catch {
    // no address (about:blank)
  }
  const overlay = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  overlay.setBackgroundColor('#00000000')
  overlay.setBorderRadius(frame.kind === 'dock' ? 0 : CARD_RADIUS)
  const wc = overlay.webContents
  try {
    return await new Promise<boolean | string | null>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (value: boolean | string | null) => {
        if (timer) clearTimeout(timer)
        resolve(value)
      }
      wc.on('console-message', (event) => {
        const message = (event as unknown as { message?: string }).message ?? ''
        if (!message.startsWith(DIALOG_TAG)) return
        let reply: { ok?: boolean; value?: string | null; hold?: boolean }
        try {
          reply = JSON.parse(message.slice(DIALOG_TAG.length))
        } catch {
          return
        }
        if (reply.hold) {
          // Someone is typing: no more waiting.
          if (timer) clearTimeout(timer)
          timer = undefined
        } else if (req.type === 'confirm') done(reply.ok === true)
        else if (req.type === 'prompt') done(reply.ok ? (reply.value ?? '') : null)
        else done(null)
      })
      wc.once('destroyed', () => done(fallback))
      page.once('destroyed', () => done(fallback))
      void wc
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DIALOG_HTML)}`)
        .then(() => {
          if (!frame.isAlive() || wc.isDestroyed()) return done(fallback)
          frame.showOverlay(overlay)
          return wc.executeJavaScript(
            `render(${JSON.stringify({ type: req.type, host, message: req.message.slice(0, 4000), def: req.def, ms: DIALOG_WAIT_MS })})`
          )
        })
        .then(() => {
          if (!wc.isDestroyed()) wc.focus()
          timer = setTimeout(() => done(fallback), DIALOG_WAIT_MS)
        })
        .catch(() => done(fallback))
    })
  } finally {
    frame.hideOverlay()
    if (!wc.isDestroyed()) wc.close()
  }
}

/** What the agent's tools add to each page: dialogs that do not block, and the pointer's styles. */
function prepare(page: WebContents): void {
  void page.executeJavaScript(SILENCE_DIALOGS).catch(() => {})
  void page.insertCSS(POINTER_CSS).catch(() => {})
}

/** The docked browser's backdrop is the same toolbar page, without room for window buttons and with a close button. */
const DOCK_HTML = CHROME_HTML.replace(`<body class="${process.platform}">`, '<body class="docked">')
const MIN_DOCK = 320
const MIN_CHAT = 380

const theme = () => (nativeTheme.shouldUseDarkColors ? THEME.dark : THEME.light)

/** The main window, when the browser should be docked in it (the setting says so and the window is there). */
function dockTarget(): BrowserWindow | undefined {
  const h = host()
  const win = h.mainWindow?.()
  return h.placement?.().mode === 'side' && win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
    ? win
    : undefined
}

interface Made {
  frame: Frame
  /** The page that holds the toolbar. */
  chrome: WebContents
}

/** A window of its own: toolbar page filling it, the page view below the toolbar. */
function makeWindow(view: WebContentsView, closed: () => void): Made {
  const win = new BrowserWindow({
    width: 1280 + 2 * FRAME,
    height: 860 + TOOLBAR_HEIGHT + FRAME,
    minWidth: 520,
    minHeight: 360,
    show: false,
    title: 'OctoCoder Browser',
    backgroundColor: theme().frame,
    // The toolbar is the title bar: macOS keeps its traffic lights in it, Windows draws its buttons over it.
    ...(IS_MAC
      ? {
          titleBarStyle: 'hiddenInset' as const,
          trafficLightPosition: { x: 18, y: 18 }
        }
      : IS_WINDOWS
        ? {
            titleBarStyle: 'hidden' as const,
            titleBarOverlay: {
              color: theme().frame,
              symbolColor: theme().symbols,
              height: TOOLBAR_HEIGHT
            }
          }
        : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  // Each chat has its own window: stagger them so they do not sit exactly on top of each other.
  const others = [...states.values()].filter((st) => st.frame?.kind === 'window' && st.frame.isAlive()).length
  if (others) {
    const [x, y] = win.getPosition()
    win.setPosition(x + 30 * (others % 8), y + 30 * (others % 8))
  }
  win.contentView.addChildView(view)
  let overlay: WebContentsView | undefined
  const layout = () => {
    const [width, height] = win.getContentSize()
    view.setBounds({
      x: FRAME,
      y: TOOLBAR_HEIGHT,
      width: Math.max(0, width - 2 * FRAME),
      height: Math.max(0, height - TOOLBAR_HEIGHT - FRAME)
    })
    overlay?.setBounds(view.getBounds())
  }
  layout()
  win.on('resize', layout)
  const onTheme = () => {
    if (win.isDestroyed()) return
    win.setBackgroundColor(theme().frame)
    if (IS_WINDOWS)
      win.setTitleBarOverlay({
        color: theme().frame,
        symbolColor: theme().symbols,
        height: TOOLBAR_HEIGHT
      })
  }
  nativeTheme.on('updated', onTheme)
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(CHROME_HTML)}`)
  win.once('ready-to-show', () => win.showInactive())
  win.on('closed', () => {
    nativeTheme.off('updated', onTheme)
    closed()
  })
  return {
    chrome: win.webContents,
    frame: {
      kind: 'window',
      isAlive: () => !win.isDestroyed(),
      setTitle: (t) => win.setTitle(t),
      reveal: () => {
        if (win.isMinimized()) win.restore()
        if (!win.isVisible()) win.showInactive()
      },
      flash: (on) => win.flashFrame(on),
      focus: () => {
        win.show()
        win.focus()
      },
      close: () => win.close(),
      showOverlay: (v) => {
        if (win.isDestroyed()) return
        overlay = v
        win.contentView.addChildView(v)
        layout()
      },
      hideOverlay: () => {
        if (overlay && !win.isDestroyed()) {
          try {
            win.contentView.removeChildView(overlay)
          } catch {
            // already removed
          }
        }
        overlay = undefined
      }
    }
  }
}

// A docked browser belongs to its chat: it is shown only while that chat is on screen, and the chat window leaves
// room for it only then.
interface Dock {
  layout(): void
  setVisible(show: boolean): void
}
const docks = new Map<string, Dock>()

/** Shows the dock of the chat on screen and hides the others; tells the chat window if there is one to make room for. */
function applyActive(): void {
  const active = host().activeChat
  let open = false
  for (const [id, dock] of docks) {
    const show = !active || id === active
    dock.setVisible(show)
    if (show) open = true
  }
  host().dockChanged?.({ open })
}
host().onActiveChat = applyActive
host().relayout = () => docks.forEach((d) => d.layout())
host().openFile = (chatId, chatTitle, file) =>
  inChat(chatId, chatTitle, () =>
    exclusive(async () => {
      activity(`Opening ${basename(file)}`)
      await navigate(browser().page, pathToFileURL(file).href, new AbortController().signal)
    })
  )
host().closeChat = (id) => {
  const st = states.get(id)
  st?.frame?.close()
  states.delete(id)
}

/**
 * Docked to the right of the chat: a backdrop view (the toolbar page, which also draws the card and glow) over the
 * strip the chat window leaves free, with the page view on top of it. The chat window gets the width through
 * dockChanged and the setting, and resizing the strip calls host().relayout.
 */
function makeDock(main: BrowserWindow, view: WebContentsView, closed: () => void): Made {
  const backdrop = new WebContentsView({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  const background = () => (nativeTheme.shouldUseDarkColors ? DOCK_BACKGROUND.dark : DOCK_BACKGROUND.light)
  backdrop.setBackgroundColor(background())
  view.setBorderRadius(0)
  main.contentView.addChildView(backdrop)
  main.contentView.addChildView(view)
  let overlay: WebContentsView | undefined
  let visible = true
  const id = state.chatId
  const layout = () => {
    if (main.isDestroyed()) return
    const [cw, ch] = main.getContentSize()
    const width = Math.round(Math.max(MIN_DOCK, Math.min(host().placement?.().width ?? 520, cw - MIN_CHAT)))
    const x = cw - width
    backdrop.setBounds({ x, y: 0, width, height: ch })
    // Below the bar and right of the panel's border, filling the rest.
    view.setBounds({
      x: x + DOCK_EDGE,
      y: DOCK_BAR,
      width: Math.max(0, width - DOCK_EDGE),
      height: Math.max(0, ch - DOCK_BAR)
    })
    overlay?.setBounds(view.getBounds())
  }
  layout()
  docks.set(id, {
    layout,
    setVisible: (show) => {
      visible = show
      for (const v of overlay ? [overlay, view, backdrop] : [view, backdrop]) v.setVisible(show)
    }
  })
  main.on('resize', layout)
  const onTheme = () => backdrop.setBackgroundColor(background())
  nativeTheme.on('updated', onTheme)
  void backdrop.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(DOCK_HTML)}`)

  let done = false
  const finish = () => {
    if (done) return
    done = true
    nativeTheme.off('updated', onTheme)
    if (!main.isDestroyed()) {
      main.off('resize', layout)
      main.off('closed', finish)
      for (const v of overlay ? [overlay, view, backdrop] : [view, backdrop]) {
        try {
          main.contentView.removeChildView(v)
        } catch {
          // already removed
        }
      }
    }
    if (!backdrop.webContents.isDestroyed()) backdrop.webContents.close()
    docks.delete(id)
    applyActive()
    closed()
  }
  main.once('closed', finish)
  applyActive()
  return {
    chrome: backdrop.webContents,
    frame: {
      kind: 'dock',
      isAlive: () => !done && !main.isDestroyed(),
      setTitle: () => {},
      reveal: () => {
        if (main.isMinimized()) main.restore()
        if (!main.isVisible()) main.showInactive()
      },
      flash: (on) => main.flashFrame(on),
      focus: () => {
        main.show()
        main.focus()
      },
      close: finish,
      showOverlay: (v) => {
        if (done || main.isDestroyed()) return
        overlay = v
        main.contentView.addChildView(v)
        v.setVisible(visible)
        layout()
      },
      hideOverlay: () => {
        if (overlay && !main.isDestroyed()) {
          try {
            main.contentView.removeChildView(overlay)
          } catch {
            // already removed
          }
        }
        overlay = undefined
      }
    }
  }
}

/** The browser, opened (without focus) if it is not open yet, and brought back if minimized. */
export function browser(): Browser {
  const open = openBrowser()
  if (open) {
    open.frame.reveal()
    return open
  }
  setUpSession()
  const view = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // Keep rendering while in the background, or screenshots and timers stall.
      backgroundThrottling: false,
      // Replaces alert/confirm/prompt before the page's own scripts run (see DIALOG_PRELOAD).
      preload: dialogPreloadPath()
    }
  })
  view.setBorderRadius(CARD_RADIUS)
  view.setBackgroundColor('#ffffff')
  const page = view.webContents
  const closed = bind(() => {
    if (!page.isDestroyed()) page.close()
    if (state.page === page) {
      state.frame = undefined
      state.chrome = undefined
      state.page = undefined
    }
  })
  const docked = dockTarget()
  const { frame, chrome } = docked ? makeDock(docked, view, closed) : makeWindow(view, closed)
  chrome.on(
    'did-finish-load',
    bind(() => renderToolbar())
  )
  // The toolbar's buttons and address bar, used by the person watching.
  chrome.on(
    'console-message',
    bind((event: unknown) => {
      const message = (event as { message?: string }).message ?? ''
      if (!message.startsWith(COMMAND_TAG)) return
      let command: { cmd?: string; arg?: string }
      try {
        command = JSON.parse(message.slice(COMMAND_TAG.length))
      } catch {
        return
      }
      const history = page.navigationHistory
      if (command.cmd === 'back' && history.canGoBack()) history.goBack()
      else if (command.cmd === 'forward' && history.canGoForward()) history.goForward()
      else if (command.cmd === 'reload') page.reload()
      else if (command.cmd === 'stop') page.stop()
      else if (command.cmd === 'go' && command.arg) void page.loadURL(addressOrSearch(command.arg)).catch(() => {})
      else if (command.cmd === 'close' && frame.kind === 'dock') frame.close()
    })
  )
  // The toolbar never goes anywhere else.
  chrome.on('will-navigate', (e) => e.preventDefault())
  chrome.setWindowOpenHandler(() => ({ action: 'deny' }))
  recordNetwork(page)
  page.setAudioMuted(true)
  // Pop-ups and target=_blank links open in this window instead.
  page.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void page.loadURL(url).catch(() => {})
    return { action: 'deny' }
  })
  // "Leave this page?" never blocks navigation.
  page.on('will-prevent-unload', (e) => e.preventDefault())
  // The page's alert/confirm/prompt: shown as a dialog inside the browser instead of a native one named after the app.
  page.ipc.on(
    DIALOG_CHANNEL,
    bind((event: Electron.IpcMainEvent, req: DialogRequest | undefined) => {
      const answer = (value: boolean | string | null) => {
        try {
          event.returnValue = value
        } catch {
          // the page is gone
        }
      }
      if (req?.type === 'enabled') return answer(!state.handsOff)
      if (!req || state.handsOff || typeof req.message !== 'string') return answer(null)
      void askInBrowser(frame, page, req).then(answer, () => answer(dialogDefault(req)))
    })
  )
  page.on(
    'dom-ready',
    bind(() => {
      if (!state.handsOff) prepare(page)
    })
  )
  const sync = bind(() => {
    if (page.isDestroyed()) return
    const url = page.getURL()
    rememberUrls([url])
    if (url !== state.toolbar.url) state.toolbar.favicon = ''
    state.toolbar.url = url
    state.toolbar.title = page.getTitle()
    state.toolbar.loading = page.isLoading()
    state.toolbar.canBack = page.navigationHistory.canGoBack()
    state.toolbar.canForward = page.navigationHistory.canGoForward()
    renderToolbar()
  })
  for (const event of [
    'did-navigate',
    'did-navigate-in-page',
    'page-title-updated',
    'did-start-loading',
    'did-stop-loading'
  ] as const)
    page.on(event as 'did-stop-loading', sync)
  page.on(
    'page-favicon-updated',
    bind((_e: unknown, favicons: string[]) => {
      state.toolbar.favicon = favicons.find((f) => /^(https?|data):/i.test(f)) ?? ''
      renderToolbar()
    })
  )

  state.frame = frame
  state.chrome = chrome
  state.page = page
  state.pointer = undefined
  state.toolbar = blankToolbar()
  void page.loadURL('about:blank')
  return { frame, page }
}

/** The window if it is open, without opening one. */
export function openBrowser(): Browser | undefined {
  const { frame, page } = state
  return frame?.isAlive() && page && !page.isDestroyed() ? { frame, page } : undefined
}

/** Moves, labels or clicks the agent's pointer drawn on the page. Never fails the action it illustrates. */
export async function showPointer(page: WebContents, signal: AbortSignal, cmd: PointerCommand): Promise<void> {
  if (state.handsOff) return
  try {
    state.pointer = await inPage(page, signal, agentPointer, {
      ...cmd,
      start: state.pointer
    })
    // Hidden for a capture: wait until the page has been drawn without it, or the capture still shows it.
    if (cmd.hidden)
      await inPage(
        page,
        signal,
        () => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(0))))
      )
  } catch {
    // a page that will not run scripts just goes without the pointer
  }
}

const MAX_PDF_BYTES = 100 * 1024 * 1024

export interface PdfDownload {
  name: string
  url: string
  file: string
  /** Settles when the download ends: whether the whole file is there. */
  done: Promise<boolean>
}

/** The browser has no PDF viewer, so a PDF arrives as a download: keep it (must set the path at once). */
function savePdf(st: BrowserState, item: Electron.DownloadItem, name: string): void {
  const file = join(mkdtempSync(join(tmpdir(), 'octocoder-pdf-')), /\.pdf$/i.test(name) ? name : `${name}.pdf`)
  item.setSavePath(file)
  item.on('updated', () => {
    if (item.getReceivedBytes() > MAX_PDF_BYTES) item.cancel()
  })
  const done = new Promise<boolean>((resolve) => item.once('done', (_e, result) => resolve(result === 'completed')))
  st.pdf = { name, url: item.getURL(), file, done }
}

/** Saves a PDF the browser is showing: its viewer gives no text, so fetch it again, with the page's cookies. */
export async function saveShownPdf(url: string, signal: AbortSignal): Promise<string> {
  if (url.startsWith('file:')) return fileURLToPath(url)
  if (state.shownPdf?.url === url && existsSync(state.shownPdf.file)) return state.shownPdf.file
  const res = await browserSession().fetch(url, { credentials: 'include', signal })
  if (!res.ok) throw new Error(`the server answered ${res.status}`)
  const bytes = Buffer.from(await res.arrayBuffer())
  if (bytes.length > MAX_PDF_BYTES) throw new Error('it is over 100 MB')
  const file = join(mkdtempSync(join(tmpdir(), 'octocoder-pdf-')), 'document.pdf')
  writeFileSync(file, bytes)
  state.shownPdf = { url, file }
  return file
}

/** The PDF the last action led to, if any. */
export function takePdf(): PdfDownload | undefined {
  const { pdf } = state
  state.pdf = undefined
  return pdf
}

export function takeDownloadNote(): string {
  const note = state.lastDownload
  state.lastDownload = undefined
  return note
    ? `\n(A download was started and cancelled: ${note}. The browser does not save files; use fetch_url or run_command to download.)`
    : ''
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done)
  })
}

/** Rejects when `ms` pass or the user presses Stop. */
export function withTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      finish()
      reject(new Error(`${what} took longer than ${Math.round(ms / 1000)} s`))
    }, ms)
    const onAbort = () => {
      finish()
      reject(new Error('Stopped by the user'))
    }
    if (signal.aborted) return onAbort()
    signal.addEventListener('abort', onAbort)
    promise.then(
      (v) => (finish(), resolve(v)),
      (e) => (finish(), reject(e))
    )
  })
}

/** Runs a function in the page (it must not use anything from outside its own body) and returns its result. */
export function inPage<A extends unknown[], R>(
  wc: WebContents,
  signal: AbortSignal,
  fn: (...args: A) => R,
  ...args: A
): Promise<Awaited<R>> {
  const code = `(${fn.toString()})(...${JSON.stringify(args)})`
  return withTimeout(wc.executeJavaScript(code, true), SCRIPT_TIMEOUT_MS, signal, 'The page script')
}

/** Waits until the page has finished loading (or LOAD_TIMEOUT_MS), plus a moment for scripts to draw it. */
export async function settle(wc: WebContents, signal: AbortSignal, first = 300): Promise<void> {
  await sleep(first, signal)
  const deadline = Date.now() + LOAD_TIMEOUT_MS
  while (wc.isLoading() && Date.now() < deadline && !signal.aborted) await sleep(100, signal)
  await sleep(300, signal)
}

/** Loads a URL. A page that keeps loading past the timeout is read as it is. */
export async function navigate(page: WebContents, url: string, signal: AbortSignal): Promise<void> {
  // A new window's first page: start loading only once the network log records, or its first requests are missed.
  if (state.net?.page === page) await Promise.race([state.net.ready, sleep(2000, signal)]).catch(() => {})
  try {
    await withTimeout(page.loadURL(url), LOAD_TIMEOUT_MS, signal, 'Loading the page')
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    if (signal.aborted) throw err
    // The address was a file to download, not a page (the caller reports it). The download can start
    // just after the load fails.
    if (/ERR_FAILED|ERR_ABORTED/.test(message)) await sleep(500, signal)
    if (state.pdf) return
    // ERR_ABORTED: the load was replaced by a redirect or another navigation, which is fine.
    if (/ERR_ABORTED|took longer than/.test(message)) return
    throw new Error(`Could not open ${url}: ${message.replace(/^.*?(ERR_[A-Z_]+).*$/s, '$1')}`)
  }
  await settle(page, signal, 100)
}

// ---------------------------------------------------------------------------
// Where the agent may go with browser_open

const MAX_SEEN = 50_000
/** Web search pages, always fine to open. */
const SEARCH_PAGES =
  /^(?:www\.)?(?:duckduckgo\.com|html\.duckduckgo\.com|google\.[a-z.]+|bing\.com|search\.brave\.com|startpage\.com|ecosia\.org)$/i

/** One spelling per address: no fragment, no trailing slash, lower-case host. */
function urlKey(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    u.hash = ''
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '')
    return `${u.protocol}//${u.host.toLowerCase().replace(/^www\./, '')}${u.pathname}${u.search}`
  } catch {
    return null
  }
}

/** Records addresses the agent has seen (links on pages it read) or been to. */
export function rememberUrls(urls: Iterable<string>): void {
  const seen = (state.seen ??= new Set())
  for (const url of urls) {
    const key = urlKey(url)
    if (!key) continue
    seen.delete(key)
    seen.add(key)
  }
  // Forget the oldest when there are too many.
  for (const key of seen) {
    if (seen.size <= MAX_SEEN) break
    seen.delete(key)
  }
}

/**
 * Why browser_open should not open this address, or null if it may: a site's home page, a web search, or an
 * address the agent has seen as a link or visited. Anything else is most likely made up.
 */
export function guessedUrl(url: string): string | null {
  const u = new URL(url)
  if ((u.pathname === '/' || u.pathname === '') && !u.search) return null
  if (SEARCH_PAGES.test(u.hostname)) return null
  if (['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null // the user's own servers
  const key = urlKey(url)
  if (key && state.seen?.has(key)) return null
  return `Not opened: ${url} is not an address you have seen as a link or visited, so it is probably a guess, and guessed addresses are often wrong or out of date. Browse like a person instead: open the site's home page (browser_open url="${u.origin}") or search (browser_open query="..."), then follow links with browser_act click, and use the site's own search box and menus. If the user gave you this exact address, call browser_open again with given_by_user=true.`
}

/** "example.com" -> "https://example.com"; only web addresses are allowed. */
export function normalizeUrl(raw: unknown): string {
  let url = String(raw ?? '').trim()
  if (!url) throw new Error('Give a URL')
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`
  const u = new URL(url)
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http and https addresses can be opened')
  return u.toString()
}

// ---------------------------------------------------------------------------
// Keyboard

const KEY_NAMES: Record<string, string> = {
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  escape: 'Escape',
  esc: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  space: 'Space',
  arrowup: 'Up',
  up: 'Up',
  arrowdown: 'Down',
  down: 'Down',
  arrowleft: 'Left',
  left: 'Left',
  arrowright: 'Right',
  right: 'Right',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  home: 'Home',
  end: 'End'
}
const MODIFIERS: Record<string, string> = {
  ctrl: 'control',
  control: 'control',
  cmd: 'meta',
  command: 'meta',
  meta: 'meta',
  alt: 'alt',
  option: 'alt',
  shift: 'shift'
}

/** Presses a key or combination like "Enter", "ArrowDown", "Control+a" or "Shift+Tab", as real keyboard input. */
export function pressKey(wc: WebContents, combo: string): void {
  const parts = combo
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
  const key = parts.pop()
  if (!key) throw new Error('Give a key to press, e.g. "Enter"')
  const modifiers = parts.map((p) => {
    const m = MODIFIERS[p.toLowerCase()]
    if (!m) throw new Error(`Unknown modifier "${p}" (use Control, Shift, Alt or Meta)`)
    return m
  }) as Array<'control' | 'meta' | 'alt' | 'shift'>
  const keyCode = KEY_NAMES[key.toLowerCase()] ?? key
  if (keyCode.length > 1 && !Object.values(KEY_NAMES).includes(keyCode) && !/^F\d{1,2}$/.test(keyCode))
    throw new Error(`Unknown key "${key}"`)
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  // The "char" event is what actually types (or submits, for Enter); shortcuts send none.
  if (!modifiers.some((m) => m === 'control' || m === 'meta' || m === 'alt')) {
    const char =
      keyCode === 'Enter' ? '\r' : keyCode === 'Space' ? ' ' : keyCode === 'Tab' ? '\t' : key.length === 1 ? key : ''
    if (char) wc.sendInputEvent({ type: 'char', keyCode: char, modifiers })
  }
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}

/** A trusted left click at a point of the page's viewport (CSS pixels). */
export function clickAt(wc: WebContents, x: number, y: number): void {
  const zoom = wc.getZoomFactor()
  const px = Math.round(x * zoom)
  const py = Math.round(y * zoom)
  wc.sendInputEvent({ type: 'mouseMove', x: px, y: py })
  wc.sendInputEvent({
    type: 'mouseDown',
    x: px,
    y: py,
    button: 'left',
    clickCount: 1
  })
  wc.sendInputEvent({
    type: 'mouseUp',
    x: px,
    y: py,
    button: 'left',
    clickCount: 1
  })
}

// ---------------------------------------------------------------------------
// Scripts that run inside the page. Each must be self-contained (they are sent as source text).

/**
 * The page as text, in reading order: headings (#), list items (-), table cells (|) and every element
 * the agent can use, numbered: [12 link "Docs" → /docs], [13 input type=email "Email" value=""].
 * The numbers stay valid until the next snapshot.
 */
export function pageSnapshot(): string {
  const w = window as unknown as {
    __octoRefs?: Map<number, Element>
    __octoDialogs?: string[]
  }
  const refs = new Map<number, Element>()
  w.__octoRefs = refs
  const ROLES = new Set([
    'button',
    'link',
    'checkbox',
    'radio',
    'tab',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'switch',
    'combobox',
    'textbox',
    'searchbox',
    'slider',
    'spinbutton',
    'treeitem'
  ])
  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'object', 'embed'])
  const BLOCK = new Set([
    'p',
    'div',
    'section',
    'article',
    'main',
    'header',
    'footer',
    'nav',
    'aside',
    'form',
    'table',
    'tr',
    'ul',
    'ol',
    'dl',
    'dt',
    'dd',
    'pre',
    'blockquote',
    'figure',
    'figcaption',
    'fieldset',
    'legend',
    'details',
    'dialog',
    'address'
  ])
  const MAX_CHARS = 400_000
  const lines: string[] = []
  let line = ''
  let total = 0
  let n = 0
  const flush = () => {
    const text = line.replace(/\s+/g, ' ').trim()
    if (text && text !== '-' && !/^#+$/.test(text)) {
      lines.push(text)
      total += text.length
    }
    line = ''
  }
  const clip = (s: string | null | undefined, max = 100) => {
    const t = (s ?? '').replace(/\s+/g, ' ').trim()
    return t.length > max ? `${t.slice(0, max - 1)}…` : t
  }
  const visible = (el: Element) => {
    if (el.getAttribute('aria-hidden') === 'true') return false
    if (
      (el as HTMLElement).checkVisibility?.({
        checkOpacity: true,
        checkVisibilityCSS: true
      } as never) !== false
    )
      return true
    return getComputedStyle(el).display === 'contents'
  }
  const interactive = (el: HTMLElement): boolean => {
    const tag = el.localName
    if (tag === 'a') return el.hasAttribute('href')
    if (tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'summary') return true
    if (tag === 'input') return (el as HTMLInputElement).type !== 'hidden'
    const role = el.getAttribute('role')
    if (role && ROLES.has(role)) return true
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return true
    return el.hasAttribute('onclick')
  }
  const nameOf = (el: HTMLElement): string => {
    const aria = el.getAttribute('aria-label')
    if (aria?.trim()) return aria
    const by = el.getAttribute('aria-labelledby')
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText ?? '')
        .join(' ')
      if (text.trim()) return text
    }
    const labels = (el as HTMLInputElement).labels
    if (labels?.length) return [...labels].map((l) => l.innerText).join(' ')
    const text = el.innerText
    if (text?.trim() && el.localName !== 'select' && el.localName !== 'textarea') return text
    const img = el.querySelector('img[alt]')
    return (
      (el as HTMLInputElement).placeholder ||
      el.getAttribute('title') ||
      img?.getAttribute('alt') ||
      ((el as HTMLInputElement).type === 'submit' || (el as HTMLInputElement).type === 'button'
        ? (el as HTMLInputElement).value
        : '') ||
      el.getAttribute('name') ||
      ''
    )
  }
  const describe = (el: HTMLElement, ref: number): string => {
    const tag = el.localName
    const role = el.getAttribute('role')
    const input = el as HTMLInputElement
    const type = tag === 'input' ? input.type || 'text' : ''
    let kind =
      role ||
      (
        {
          a: 'link',
          button: 'button',
          select: 'select',
          textarea: 'textbox',
          summary: 'button'
        } as Record<string, string>
      )[tag] ||
      (tag === 'input'
        ? type === 'checkbox' || type === 'radio'
          ? type
          : ['submit', 'button', 'reset', 'image'].includes(type)
            ? 'button'
            : `input type=${type}`
        : el.isContentEditable
          ? 'textbox (editable)'
          : 'clickable')
    const parts = [`${ref} ${kind}`]
    const name = clip(nameOf(el))
    if (name) parts.push(JSON.stringify(name))
    if (
      tag === 'textarea' ||
      (tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'image'].includes(type))
    ) {
      const value = type === 'password' ? (input.value ? '••••' : '') : clip(input.value, 80)
      parts.push(`value=${JSON.stringify(value)}`)
      if (input.placeholder && clip(input.placeholder) !== name)
        parts.push(`placeholder=${JSON.stringify(clip(input.placeholder, 60))}`)
    } else if (el.isContentEditable && tag !== 'input') {
      parts.push(`text=${JSON.stringify(clip(el.innerText, 200))}`)
    }
    if (type === 'checkbox' || type === 'radio') parts.push(input.checked ? 'checked' : 'unchecked')
    const ariaChecked = el.getAttribute('aria-checked')
    if (ariaChecked) parts.push(ariaChecked === 'true' ? 'checked' : 'unchecked')
    if (tag === 'select') {
      const select = el as HTMLSelectElement
      const options = [...select.options]
      parts.push(`selected=${JSON.stringify(clip(select.selectedOptions[0]?.text ?? '', 60))}`)
      parts.push(
        `options: ${options
          .slice(0, 20)
          .map((o) => clip(o.text, 40))
          .join(' | ')}${options.length > 20 ? ` | … (${options.length} in all)` : ''}`
      )
    }
    if (tag === 'a') {
      const href = (el as HTMLAnchorElement).href
      if (href && !href.startsWith('javascript:')) {
        try {
          const u = new URL(href)
          parts.push(`→ ${clip(u.origin === location.origin ? u.pathname + u.search + u.hash : href, 80)}`)
        } catch {
          // not a URL
        }
      }
    }
    const expanded = el.getAttribute('aria-expanded')
    if (expanded) parts.push(`expanded=${expanded}`)
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled')
    return `[${parts.join(' ')}]`
  }
  const walkChildren = (parent: Node) => {
    if (parent instanceof HTMLSlotElement) {
      const assigned = parent.assignedNodes({ flatten: true })
      for (const c of assigned.length ? assigned : [...parent.childNodes]) walk(c)
      return
    }
    const root = (parent as Element).shadowRoot
    for (const c of root ? [...root.childNodes] : [...parent.childNodes]) walk(c)
  }
  const walk = (node: Node): void => {
    if (total > MAX_CHARS) return
    if (node.nodeType === Node.TEXT_NODE) {
      line += node.textContent ?? ''
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const tag = el.localName
    if (SKIP.has(tag)) return
    if (tag === 'iframe') {
      flush()
      lines.push(
        `[iframe ${JSON.stringify(clip(el.getAttribute('title') || (el as HTMLIFrameElement).src, 80))}: its content is not shown]`
      )
      return
    }
    if (!visible(el)) return
    if (tag === 'br' || tag === 'hr') return flush()
    // Pictures, drawings and videos big enough to matter get a number, so browser_images can show them.
    if (tag === 'img' || tag === 'svg' || tag === 'canvas' || tag === 'video') {
      const r = el.getBoundingClientRect()
      const big = tag === 'img' ? r.width >= 24 && r.height >= 24 : r.width >= 48 && r.height >= 48
      const label = clip(
        tag === 'img'
          ? el.getAttribute('alt')
          : el.getAttribute('aria-label') || el.querySelector('title')?.textContent || el.getAttribute('title'),
        80
      )
      if (!big) {
        if (label && tag !== 'canvas') line += ` [image: ${label}] `
        return
      }
      const ref = ++n
      refs.set(ref, el)
      const img = el as unknown as HTMLImageElement
      const video = el as unknown as HTMLVideoElement
      const size =
        tag === 'img' && img.naturalWidth
          ? `${img.naturalWidth}×${img.naturalHeight}`
          : tag === 'video' && video.videoWidth
            ? `${video.videoWidth}×${video.videoHeight}`
            : `${Math.round(r.width)}×${Math.round(r.height)}`
      line += ` [${ref} ${tag === 'img' || tag === 'svg' ? 'image' : tag}${label ? ` ${JSON.stringify(label)}` : ''} ${size}] `
      return
    }
    if (interactive(el)) {
      const ref = ++n
      refs.set(ref, el)
      const desc = describe(el, ref)
      // A big clickable container (a card): name it, then show what is inside.
      const container =
        !['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(tag) &&
        !el.getAttribute('role') &&
        (el.innerText ?? '').length > 100
      if (container) {
        flush()
        lines.push(`[${ref} clickable]`)
        walkChildren(el)
        flush()
      } else line += ` ${desc} `
      return
    }
    const heading = /^h([1-6])$/.exec(tag)
    if (heading) {
      flush()
      line = `${'#'.repeat(Number(heading[1]))} `
      walkChildren(el)
      return flush()
    }
    if (tag === 'li') {
      flush()
      line = '- '
      walkChildren(el)
      return flush()
    }
    if (tag === 'td' || tag === 'th') {
      walkChildren(el)
      line += ' | '
      return
    }
    const display = BLOCK.has(tag) ? 'block' : getComputedStyle(el).display
    if (
      display === 'block' ||
      display === 'flex' ||
      display === 'grid' ||
      display === 'list-item' ||
      display === 'table'
    ) {
      flush()
      walkChildren(el)
      return flush()
    }
    walkChildren(el)
  }
  if (document.body) walk(document.body)
  flush()
  const header = [`URL: ${location.href}`, `Title: ${document.title || '(none)'}`]
  const dialogs = w.__octoDialogs?.splice(0) ?? []
  if (dialogs.length) header.push(`Dialogs shown by the page: ${dialogs.map((d) => clip(d, 200)).join('; ')}`)
  if (total > MAX_CHARS) lines.push('[… the page is very long; the rest is not shown]')
  return `${header.join('\n')}\n\n${lines.join('\n') || '(the page shows no text)'}`
}

/** Scrolls element [ref] into view and says where its centre is, and whether something covers it there. */
export interface Spot {
  error?: string
  /** Centre of the element in the viewport; -1 when it has no size. */
  x?: number
  y?: number
  /** What covers the element's centre, if something else does. */
  covered?: string
  tag?: string
  /** Input type, for fields. */
  type?: string
  /** A short name for the toolbar and the pointer's label. */
  name?: string
  box?: { left: number; top: number; width: number; height: number }
}

export function locateRef(ref: number): Spot {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref) as
    HTMLElement | undefined
  if (!el)
    return {
      error: `There is no element [${ref}]. Call browser_read to number the elements again.`
    }
  if (!el.isConnected)
    return {
      error: `Element [${ref}] is no longer on the page. Call browser_read to number the elements again.`
    }
  el.scrollIntoView({
    block: 'center',
    inline: 'center',
    behavior: 'instant' as ScrollBehavior
  })
  const r = el.getBoundingClientRect()
  const raw =
    el.getAttribute('aria-label') ||
    el.innerText ||
    (el as HTMLInputElement).placeholder ||
    (el as HTMLInputElement).value ||
    el.getAttribute('title') ||
    el.getAttribute('name') ||
    ''
  const flat = raw.replace(/\s+/g, ' ').trim()
  const name = flat.length > 40 ? `${flat.slice(0, 39)}…` : flat
  const type = el instanceof HTMLInputElement ? el.type : undefined
  const box = { left: r.left, top: r.top, width: r.width, height: r.height }
  if (r.width === 0 || r.height === 0) return { x: -1, y: -1, tag: el.localName, name, type }
  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  const top = document.elementFromPoint(x, y)
  const hit = !!top && (top === el || el.contains(top) || top.contains(el))
  const covered =
    hit || !top
      ? undefined
      : `${top.localName}${top.id ? `#${top.id}` : ''}${top.className && typeof top.className === 'string' ? `.${top.className.trim().split(/\s+/)[0]}` : ''}`
  return { x, y, covered, tag: el.localName, name, type, box }
}

export interface PointerCommand {
  /** Glide to this point of the viewport. */
  x?: number
  y?: number
  /** Show a click ripple where the pointer is. */
  click?: boolean
  /** Outline this area; null removes the outline. */
  box?: { left: number; top: number; width: number; height: number } | null
  /** Text next to the pointer; '' hides it. */
  label?: string
  /** Hide the whole layer (for screenshots), or show it again. */
  hidden?: boolean
  /** Where the pointer was on the previous page. */
  start?: { x: number; y: number }
}

/**
 * Runs in the page: draws the agent's pointer, its label, an outline around its target and click
 * ripples. Built with DOM calls only (no innerHTML), so pages with Trusted Types allow it; its styles
 * come from POINTER_CSS. Returns where the pointer is.
 */
export function agentPointer(cmd: PointerCommand): { x: number; y: number } {
  const ID = '__octo_agent_pointer'
  let layer = document.getElementById(ID)
  if (!layer) {
    layer = document.createElement('div')
    layer.id = ID
    const box = document.createElement('div')
    box.className = 'octo-agent-box'
    const NS = 'http://www.w3.org/2000/svg'
    const cursor = document.createElementNS(NS, 'svg')
    cursor.setAttribute('class', 'octo-agent-cursor')
    cursor.setAttribute('viewBox', '0 0 24 24')
    // Coral gradient, like the octopus.
    const defs = document.createElementNS(NS, 'defs')
    const gradient = document.createElementNS(NS, 'linearGradient')
    gradient.setAttribute('id', 'octo-agent-gradient')
    gradient.setAttribute('x1', '0')
    gradient.setAttribute('y1', '0')
    gradient.setAttribute('x2', '1')
    gradient.setAttribute('y2', '1')
    for (const [offset, color] of [
      ['0', '#ff8fab'],
      ['1', '#e2466f']
    ]) {
      const stop = document.createElementNS(NS, 'stop')
      stop.setAttribute('offset', offset)
      stop.setAttribute('stop-color', color)
      gradient.appendChild(stop)
    }
    defs.appendChild(gradient)
    const arrow = document.createElementNS(NS, 'path')
    arrow.setAttribute(
      'd',
      'M4.5 3.2 Q3.6 2.7 3.9 3.7 L8.6 20.2 Q8.9 21.1 9.5 20.4 L12.9 14.6 Q13.2 14.1 13.8 14 L20.1 12.6 Q21 12.3 20.2 11.8 Z'
    )
    arrow.setAttribute('fill', 'url(#octo-agent-gradient)')
    cursor.append(defs, arrow)
    const label = document.createElement('div')
    label.className = 'octo-agent-label'
    const labelText = document.createElement('span')
    labelText.className = 'octo-agent-text'
    label.appendChild(labelText)
    layer.append(box, cursor, label)
    document.documentElement.appendChild(layer)
    // Appear where the pointer last was (or mid-screen), without gliding there.
    const start = cmd.start ?? {
      x: Math.round(innerWidth / 2),
      y: Math.round(innerHeight / 3)
    }
    layer.dataset.x = String(start.x)
    layer.dataset.y = String(start.y)
    cursor.style.transition = 'none'
    cursor.style.transform = `translate(${start.x}px, ${start.y}px)`
    void cursor.getBoundingClientRect()
    cursor.style.transition = ''
  }
  const cursor = layer.querySelector('.octo-agent-cursor') as SVGElement
  const label = layer.querySelector('.octo-agent-label') as HTMLElement
  const labelText = layer.querySelector('.octo-agent-text') as HTMLElement
  const box = layer.querySelector('.octo-agent-box') as HTMLElement
  if (cmd.hidden !== undefined) layer.style.setProperty('display', cmd.hidden ? 'none' : 'block', 'important')
  const x = Math.round(cmd.x ?? Number(layer.dataset.x))
  const y = Math.round(cmd.y ?? Number(layer.dataset.y))
  layer.dataset.x = String(x)
  layer.dataset.y = String(y)
  cursor.style.transform = `translate(${x}px, ${y}px)`
  // The label sits below-right of the pointer, kept inside the window.
  const lx = Math.min(x + 20, Math.max(0, innerWidth - 240))
  const ly = Math.min(y + 24, innerHeight - 34)
  label.style.transform = `translate(${lx}px, ${ly}px)`
  if (cmd.label !== undefined) {
    labelText.textContent = cmd.label
    label.style.opacity = cmd.label ? '1' : '0'
  }
  if (cmd.box === null) box.style.opacity = '0'
  else if (cmd.box) {
    box.style.left = `${cmd.box.left - 3}px`
    box.style.top = `${cmd.box.top - 3}px`
    box.style.width = `${cmd.box.width + 6}px`
    box.style.height = `${cmd.box.height + 6}px`
    box.style.opacity = '1'
  }
  if (cmd.click) {
    // A ring that spreads out and a quick dot under it.
    for (const kind of ['', ' inner']) {
      const ripple = document.createElement('div')
      ripple.className = `octo-agent-ripple${kind}`
      ripple.style.left = `${x}px`
      ripple.style.top = `${y}px`
      layer.appendChild(ripple)
      setTimeout(() => ripple.remove(), 800)
    }
    // The pointer dips as it clicks.
    cursor.animate([{ scale: '1' }, { scale: '0.82' }, { scale: '1' }], {
      duration: 220,
      easing: 'ease-out'
    })
  }
  return { x, y }
}

/** One picture on the page, as listImages and imageInfo describe it. */
export interface PageImage {
  ref: number
  kind: 'img' | 'svg' | 'canvas' | 'video' | 'background'
  label: string
  /** The file's own size (img, video), or the size on screen. */
  width: number
  height: number
  /** The image file's address: http(s) or data: (img, CSS background). */
  src?: string
  /** Where it is on screen now (viewport CSS pixels). */
  rect: { left: number; top: number; width: number; height: number }
  inView: boolean
}

/**
 * Numbers every picture on the page (images, also those inside links and cards, drawings, canvases, videos)
 * and describes them, in page order. Numbers it already has are kept; new ones continue after the last.
 */
export function listImages(): PageImage[] {
  const w = window as unknown as { __octoRefs?: Map<number, Element> }
  const refs = (w.__octoRefs ??= new Map())
  const known = new Map<Element, number>()
  for (const [ref, el] of refs) known.set(el, ref)
  let next = Math.max(0, ...refs.keys())
  const out: PageImage[] = []
  const all = document.querySelectorAll('img, svg, canvas, video')
  for (const el of all) {
    if (out.length >= 80) break
    if (el.localName === 'svg' && el.parentElement?.closest('svg')) continue
    if (el.getAttribute('aria-hidden') === 'true' && el.localName === 'svg') continue
    if (
      (el as HTMLElement).checkVisibility?.({
        checkOpacity: true,
        checkVisibilityCSS: true
      } as never) === false
    )
      continue
    const r = el.getBoundingClientRect()
    const img = el as HTMLImageElement
    const video = el as HTMLVideoElement
    const kind = el.localName as PageImage['kind']
    const natural =
      kind === 'img'
        ? { w: img.naturalWidth, h: img.naturalHeight }
        : kind === 'video'
          ? { w: video.videoWidth, h: video.videoHeight }
          : { w: 0, h: 0 }
    // Skip icons and spacers (judged by their size on screen; not-yet-loaded lazy images by their file).
    const shownW = r.width || natural.w
    const shownH = r.height || natural.h
    if (shownW < 40 || shownH < 40) continue
    let ref = known.get(el)
    if (ref === undefined) {
      ref = ++next
      refs.set(ref, el)
    }
    const label = (
      kind === 'img'
        ? img.alt ||
          img.title ||
          el.closest('figure')?.querySelector('figcaption')?.textContent ||
          el.closest('a')?.getAttribute('aria-label') ||
          (el.closest('a') as HTMLElement | null)?.innerText ||
          ''
        : el.getAttribute('aria-label') || el.querySelector('title')?.textContent || el.getAttribute('title') || ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100)
    out.push({
      ref,
      kind,
      label,
      width: natural.w || Math.round(r.width),
      height: natural.h || Math.round(r.height),
      src: kind === 'img' ? img.currentSrc || img.src : kind === 'video' ? video.poster || undefined : undefined,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      inView: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
    })
  }
  // Pictures set as CSS backgrounds (hero images, thumbnails). Checking every element is slow, so only the first few thousand.
  const elements = document.body?.getElementsByTagName('*') ?? []
  for (let i = 0; i < elements.length && i < 4000 && out.length < 80; i++) {
    const el = elements[i] as HTMLElement
    if (['img', 'svg', 'canvas', 'video', 'script', 'style'].includes(el.localName) || el.closest('svg')) continue
    const bg = getComputedStyle(el).backgroundImage
    if (!bg || bg === 'none' || !bg.includes('url(')) continue
    const r = el.getBoundingClientRect()
    if (r.width < 80 || r.height < 80) continue
    if (
      el.checkVisibility?.({
        checkOpacity: true,
        checkVisibilityCSS: true
      } as never) === false
    )
      continue
    const url = /url\(["']?(.*?)["']?\)/.exec(bg)?.[1]
    if (!url) continue
    let ref = known.get(el)
    if (ref === undefined) {
      ref = ++next
      refs.set(ref, el)
    }
    out.push({
      ref,
      kind: 'background',
      label: (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100),
      width: Math.round(r.width),
      height: Math.round(r.height),
      src: new URL(url, location.href).href,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      inView: r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
    })
  }
  return out
}

/**
 * The picture behind element [ref]: the element itself if it is one, else the biggest picture inside it
 * (a link or card around a photo), else its CSS background image. Scrolls it into view.
 */
export function imageInfo(ref: number): PageImage | { error: string } {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref) as
    HTMLElement | undefined
  if (!el)
    return {
      error: `There is no element [${ref}]. Call browser_images (or browser_read) to number them again.`
    }
  if (!el.isConnected)
    return {
      error: `Element [${ref}] is no longer on the page. Call browser_images to number the pictures again.`
    }
  const isPicture = (e: Element) => ['img', 'svg', 'canvas', 'video'].includes(e.localName)
  let target: Element = el
  if (!isPicture(el)) {
    let best: Element | null = null
    let area = 0
    for (const c of el.querySelectorAll('img, svg, canvas, video')) {
      const r = c.getBoundingClientRect()
      if (r.width * r.height > area) {
        area = r.width * r.height
        best = c
      }
    }
    if (best && area >= 400) target = best
  }
  target.scrollIntoView({
    block: 'center',
    inline: 'center',
    behavior: 'instant' as ScrollBehavior
  })
  const r = target.getBoundingClientRect()
  const rect = { left: r.left, top: r.top, width: r.width, height: r.height }
  const inView = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth
  const kind = target.localName as PageImage['kind']
  if (isPicture(target)) {
    const img = target as HTMLImageElement
    const video = target as HTMLVideoElement
    return {
      ref,
      kind,
      label: (kind === 'img'
        ? img.alt ||
          img.title ||
          target.closest('figure')?.querySelector('figcaption')?.textContent ||
          (target.closest('a') as HTMLElement | null)?.innerText ||
          ''
        : target.getAttribute('aria-label') || target.getAttribute('title') || ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 100),
      width:
        kind === 'img'
          ? img.naturalWidth || Math.round(r.width)
          : kind === 'video'
            ? video.videoWidth || Math.round(r.width)
            : Math.round(r.width),
      height:
        kind === 'img'
          ? img.naturalHeight || Math.round(r.height)
          : kind === 'video'
            ? video.videoHeight || Math.round(r.height)
            : Math.round(r.height),
      src: kind === 'img' ? img.currentSrc || img.src : undefined,
      rect,
      inView
    }
  }
  const bg = /url\(["']?(.*?)["']?\)/.exec(getComputedStyle(target).backgroundImage)?.[1]
  if (bg)
    return {
      ref,
      kind: 'background',
      label: target.getAttribute('aria-label') || '',
      width: Math.round(r.width),
      height: Math.round(r.height),
      src: new URL(bg, location.href).href,
      rect,
      inView
    }
  if (r.width < 8 || r.height < 8) return { error: `Element [${ref}] has no picture in it.` }
  // Something without an image file (a chart made of divs, a styled box): show how it looks on screen.
  return {
    ref,
    kind: 'background',
    label: '',
    width: Math.round(r.width),
    height: Math.round(r.height),
    rect,
    inView
  }
}

/** Clicks element [ref] from a script (when a real click cannot reach it). */
export function scriptClick(ref: number): void {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref) as
    HTMLElement | undefined
  el?.click()
}

/** Focuses element [ref] and selects its content, so typed text replaces it (or not, with clear=false). */
export function focusForTyping(ref: number, clear: boolean): string | null {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref) as
    HTMLElement | undefined
  if (!el || !el.isConnected)
    return `Element [${ref}] is no longer on the page. Call browser_read to number the elements again.`
  el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior })
  el.focus()
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (clear) el.select()
    else el.setSelectionRange(el.value.length, el.value.length)
  } else if (el.isContentEditable) {
    const range = document.createRange()
    range.selectNodeContents(el)
    if (!clear) range.collapse(false)
    const sel = getSelection()
    sel?.removeAllRanges()
    sel?.addRange(range)
  } else return `Element [${ref}] (${el.localName}) is not a text field`
  return null
}

/** After typing: the field's text, to check the keystrokes arrived. */
export function fieldValue(ref: number): string | null {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref) as
    HTMLElement | undefined
  if (!el) return null
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : el.innerText
}

/** Sets a field's value from a script, the way frameworks (React, Vue…) notice it. */
export function setFieldValue(ref: number, text: string, clear: boolean): void {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref) as
    HTMLElement | undefined
  if (!el) return
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    const value = clear ? text : el.value + text
    if (setter) setter.call(el, value)
    else el.value = value
  } else if (el.isContentEditable) {
    if (clear) el.textContent = text
    else el.textContent += text
  }
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

/** Picks an option of a <select> by its text or value. */
export function selectOption(ref: number, choice: string): string {
  const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref)
  if (!(el instanceof HTMLSelectElement))
    return `Element [${ref}] is not a dropdown (<select>). Click it instead, then click the option.`
  const wanted = choice.trim().toLowerCase()
  const options = [...el.options]
  const option =
    options.find((o) => o.value === choice || o.text.trim().toLowerCase() === wanted) ??
    options.find((o) => o.text.trim().toLowerCase().includes(wanted))
  if (!option) return `No option "${choice}". Options: ${options.map((o) => o.text.trim()).join(' | ')}`
  el.value = option.value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  return `Selected "${option.text.trim()}"`
}

/** Scrolls the page (or the scrollable box under the middle of the screen, or element [ref] into view). */
export function scrollPage(direction: string, ref: number | null): string {
  if (ref !== null) {
    const el = (window as unknown as { __octoRefs?: Map<number, Element> }).__octoRefs?.get(ref)
    if (!el) return `There is no element [${ref}]`
    el.scrollIntoView({
      block: 'center',
      behavior: 'instant' as ScrollBehavior
    })
    return `Scrolled element [${ref}] into view`
  }
  const sign = direction === 'up' ? -1 : 1
  const amount = sign * Math.round(innerHeight * 0.85)
  const page = document.scrollingElement ?? document.documentElement
  const before = page.scrollTop
  if (direction === 'top' || direction === 'bottom') {
    page.scrollTop = direction === 'top' ? 0 : page.scrollHeight
  } else page.scrollBy(0, amount)
  if (page.scrollTop !== before) {
    const max = page.scrollHeight - innerHeight
    return `Scrolled the page to ${Math.round(page.scrollTop)} of ${Math.max(0, Math.round(max))} px`
  }
  // The page itself does not scroll: try the scrollable box in the middle of the screen (chat apps, docs…).
  let box = document.elementFromPoint(innerWidth / 2, innerHeight / 2) as HTMLElement | null
  while (box && !(box.scrollHeight > box.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(box).overflowY)))
    box = box.parentElement
  if (!box) return 'Nothing to scroll there: the page is already at its end'
  const start = box.scrollTop
  if (direction === 'top' || direction === 'bottom') box.scrollTop = direction === 'top' ? 0 : box.scrollHeight
  else box.scrollBy(0, amount)
  return box.scrollTop !== start
    ? `Scrolled the box <${box.localName}> to ${Math.round(box.scrollTop)} of ${box.scrollHeight - box.clientHeight} px`
    : 'Already at the end'
}

// ---------------------------------------------------------------------------
// Network log: what the page loads, recorded with the Chrome DevTools Protocol (the Network panel's source).
// Only the Network domain is used: it watches requests from outside and runs nothing in the page.

/** Requests kept in the log (the oldest are dropped). */
const NET_MAX_ENTRIES = 1500

export interface NetEntry {
  /** Number shown to the model (browser_network id). */
  id: number
  /** CDP request id: shared by the hops of a redirect, so only the last hop has a body. */
  requestId: string
  /** Which page the request belongs to: counts up at each navigation of the main frame. */
  page: number
  url: string
  method: string
  /** CDP resource type: Document, Script, XHR, Fetch, Image, … */
  type: string
  /** Wall-clock start, in ms. */
  started: number
  /** CDP timestamps (seconds), for the duration. */
  t0: number
  t1?: number
  status?: number
  statusText?: string
  mime?: string
  protocol?: string
  remote?: string
  fromCache?: boolean
  bytes?: number
  failed?: string
  /** Redirected to another address (this hop has no body). */
  redirected?: boolean
  requestHeaders: Record<string, string>
  responseHeaders?: Record<string, string>
  postData?: string
  hasPostData?: boolean
  initiator?: string
}

interface NetLog {
  page: WebContents
  /** Settles once recording has started. */
  ready: Promise<unknown>
  entries: NetEntry[]
  byRequest: Map<string, NetEntry>
  next: number
  pageNo: number
  mainFrame?: string
}

/** Starts recording the page's network traffic (once per page; again after DevTools or a crash detached it). */
export function recordNetwork(page: WebContents): void {
  if (page.isDestroyed()) return
  if (state.net?.page === page && page.debugger.isAttached()) return
  const log: NetLog =
    state.net?.page === page
      ? state.net
      : {
          page,
          ready: Promise.resolve(),
          entries: [],
          byRequest: new Map(),
          next: 1,
          pageNo: 1
        }
  state.net = log
  const dbg = page.debugger
  try {
    if (!dbg.isAttached()) dbg.attach('1.3')
  } catch {
    return // someone else is debugging the page (e.g. DevTools is open): no log until it lets go
  }
  log.ready = dbg
    .sendCommand('Network.enable', {
      maxTotalBufferSize: 50_000_000,
      maxResourceBufferSize: 10_000_000
    })
    .catch(() => {})
  void dbg
    .sendCommand('Page.getFrameTree')
    .then((r: { frameTree?: { frame?: { id?: string } } }) => (log.mainFrame = r.frameTree?.frame?.id))
    .catch(() => {})
  if ((dbg as unknown as { __octoNet?: boolean }).__octoNet) return
  ;(dbg as unknown as { __octoNet?: boolean }).__octoNet = true

  const add = (entry: NetEntry) => {
    log.entries.push(entry)
    log.byRequest.set(entry.requestId, entry)
    if (log.entries.length > NET_MAX_ENTRIES) {
      const old = log.entries.splice(0, log.entries.length - NET_MAX_ENTRIES)
      for (const e of old) if (log.byRequest.get(e.requestId) === e) log.byRequest.delete(e.requestId)
    }
  }
  const finishResponse = (e: NetEntry, r: CdpResponse) => {
    e.status = r.status
    e.statusText = r.statusText
    e.mime = r.mimeType
    e.protocol = r.protocol
    e.remote = r.remoteIPAddress ? `${r.remoteIPAddress}:${r.remotePort ?? ''}` : undefined
    e.fromCache = !!(r.fromDiskCache || r.fromServiceWorker || r.fromPrefetchCache)
    e.responseHeaders = flatHeaders(r.headers)
  }

  const owner = stateFor(chats.getStore() ?? '')
  dbg.on('message', (_event, method, params: any) => {
    if (log !== owner.net) return
    switch (method) {
      case 'Network.requestWillBeSent': {
        const prev = log.byRequest.get(params.requestId)
        if (prev && params.redirectResponse) {
          finishResponse(prev, params.redirectResponse)
          prev.redirected = true
          prev.t1 = params.timestamp
        }
        if (params.type === 'Document' && (!log.mainFrame || params.frameId === log.mainFrame) && !prev) log.pageNo++
        const init = params.initiator
        add({
          id: log.next++,
          requestId: params.requestId,
          page: log.pageNo,
          url: params.request?.url ?? '',
          method: params.request?.method ?? 'GET',
          type: params.type ?? 'Other',
          started: Math.round((params.wallTime ?? Date.now() / 1000) * 1000),
          t0: params.timestamp,
          requestHeaders: flatHeaders(params.request?.headers),
          postData: params.request?.postData,
          hasPostData: !!params.request?.hasPostData,
          initiator:
            init?.url ??
            init?.stack?.callFrames?.[0]?.url ??
            (init?.type && init.type !== 'other' ? init.type : undefined)
        })
        break
      }
      case 'Network.responseReceived': {
        const e = log.byRequest.get(params.requestId)
        if (e) {
          finishResponse(e, params.response)
          if (params.type) e.type = params.type
        }
        break
      }
      case 'Network.loadingFinished': {
        const e = log.byRequest.get(params.requestId)
        if (e) {
          e.t1 = params.timestamp
          e.bytes = params.encodedDataLength
        }
        break
      }
      case 'Network.loadingFailed': {
        const e = log.byRequest.get(params.requestId)
        if (e) {
          e.t1 = params.timestamp
          e.failed = params.canceled
            ? 'cancelled'
            : params.blockedReason
              ? `blocked (${params.blockedReason})`
              : params.errorText || 'failed'
        }
        break
      }
    }
  })
  // The listener stays on the debugger object, so a later attach (after DevTools let go) reuses it.
}

interface CdpResponse {
  status: number
  statusText?: string
  mimeType?: string
  protocol?: string
  remoteIPAddress?: string
  remotePort?: number
  fromDiskCache?: boolean
  fromServiceWorker?: boolean
  fromPrefetchCache?: boolean
  headers?: Record<string, unknown>
}

function flatHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers ?? {})) out[k] = String(v)
  return out
}

/** The network log of the open page (recording it from now on if it was not yet), or undefined if no page is open. */
export function networkLog(): NetLog | undefined {
  const page = state.page
  if (!page || page.isDestroyed()) return undefined
  recordNetwork(page)
  return state.net?.page === page ? state.net : undefined
}

/** Empties the log. */
export function clearNetworkLog(): void {
  if (!state.net) return
  state.net.entries = []
  state.net.byRequest.clear()
}

/** The response body of a request, if the browser still has it. */
export async function responseBody(entry: NetEntry): Promise<{ body: string; base64: boolean } | string> {
  const log = state.net
  if (!log || log.page.isDestroyed()) return 'The page is gone.'
  if (entry.redirected) return 'No body: the server redirected this request.'
  if (entry.failed) return `No body: the request ${entry.failed}.`
  if (entry.t1 === undefined) return 'No body yet: the response is still loading.'
  if (log.byRequest.get(entry.requestId) !== entry) return 'No body: the browser no longer has it.'
  try {
    const r = (await log.page.debugger.sendCommand('Network.getResponseBody', {
      requestId: entry.requestId
    })) as {
      body: string
      base64Encoded: boolean
    }
    return { body: r.body, base64: r.base64Encoded }
  } catch (e) {
    return `No body: ${(e as Error).message.replace(/^.*?:\s*/, '') || 'the browser no longer has it'}.`
  }
}

/** The request body (sent data) when the log only noted that there was one. */
export async function requestBody(entry: NetEntry): Promise<string | undefined> {
  if (entry.postData !== undefined || !entry.hasPostData) return entry.postData
  const log = state.net
  if (!log || log.page.isDestroyed()) return undefined
  try {
    const r = (await log.page.debugger.sendCommand('Network.getRequestPostData', { requestId: entry.requestId })) as {
      postData: string
    }
    return r.postData
  } catch {
    return undefined
  }
}
