// The About window: the splash screen's look (swimming octopus on deep blue), with the version, the
// update status and a button for its next step, links to the project, and the copyright.
//
// It has no preload: its buttons call window.open('octocoder:<action>'), which the window-open
// handler below turns into an action and refuses; web links open in the browser.

import { BrowserWindow, shell } from 'electron'
import type { UpdateState } from '@shared/types'
import { OCTOPUS_INNER, OCTOPUS_VIEWBOX } from '../shared/octopus'

export type AboutAction = 'check' | 'download' | 'install'

export interface AboutOptions {
  version: string
  homepage?: string
  author?: string
  /** Translates a menu label (see shared/menu.ts) and fills its placeholders. */
  t(text: string, vars?: Record<string, string>): string
  update(): UpdateState
  onAction(action: AboutAction): void
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The update line and button, from the update state. */
function updateView(o: AboutOptions): { status: string; button: string; action?: AboutAction } {
  const u = o.update()
  const version = u.latest?.version ?? ''
  const available = o.t('Version {version} is available', { version })
  switch (u.status) {
    case 'checking':
      return { status: '', button: o.t('Checking for Updates…') }
    case 'downloading':
      return { status: available, button: o.t('Downloading Update…') }
    case 'installing':
      return { status: available, button: o.t('Installing Update…') }
    case 'ready':
      return { status: available, button: o.t('Restart to Update to {version}', { version }), action: 'install' }
    case 'up-to-date':
      return { status: o.t('You’re up to date'), button: o.t('Check for Updates…'), action: 'check' }
  }
  if (u.latest)
    return u.canInstall
      ? { status: available, button: o.t('Download Update {version}', { version }), action: 'download' }
      : { status: available, button: o.t('Get Version {version}…', { version }), action: 'install' }
  return {
    status: u.status === 'error' ? o.t('Could not check for updates') : '',
    button: o.t('Check for Updates…'),
    action: 'check'
  }
}

function html(o: AboutOptions): string {
  const view = updateView(o)
  const year = new Date().getFullYear()
  const links = o.homepage
    ? `<button onclick="go('${esc(o.homepage)}')">GitHub</button>
       <button onclick="go('${esc(o.homepage)}/releases')">${esc(o.t('Release Notes'))}</button>`
    : ''
  const versions = `Electron ${process.versions.electron} · Chromium ${process.versions.chrome.split('.')[0]} · Node ${process.versions.node}`
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(o.t('About {app}'))}</title><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Ubuntu,sans-serif;-webkit-user-select:none;cursor:default}
.card{position:absolute;inset:0;border-radius:22px;overflow:hidden;background:linear-gradient(#243372,#0b1130);box-shadow:inset 0 0 0 1px #ffffff1f;-webkit-app-region:drag;display:flex;flex-direction:column;align-items:center;color:#dbe4ff}
.glow{position:absolute;inset:0;background:radial-gradient(circle at 50% 26%,#5b7cff90,transparent 52%);pointer-events:none}
.bubble{position:absolute;bottom:-12px;border-radius:50%;border:1px solid #9fb4ff55;background:#9fb4ff14;animation:rise linear infinite;pointer-events:none}
@keyframes rise{0%{transform:translateY(0);opacity:0}10%{opacity:1}90%{opacity:.8}100%{transform:translateY(-480px);opacity:0}}
.close{position:absolute;top:12px;right:12px;width:26px;height:26px;border-radius:50%;border:0;background:#ffffff14;color:#dbe4ff;font-size:16px;line-height:26px;padding:0;-webkit-app-region:no-drag}
.close:hover{background:#ffffff2a}
.octo{position:relative;width:150px;height:162px;margin-top:30px;animation:swim 2.6s ease-in-out infinite}
@keyframes swim{0%,100%{transform:translate(-10px,4px) rotate(-3deg)}25%{transform:translate(0,-6px) rotate(2deg)}50%{transform:translate(10px,4px) rotate(3deg)}75%{transform:translate(0,-6px) rotate(-2deg)}}
.octo svg{width:100%;height:100%;overflow:visible;filter:drop-shadow(0 12px 16px #0006)}
h1{position:relative;margin:18px 0 0;font-size:24px;font-weight:650;letter-spacing:.02em;color:#fff}
.version{position:relative;margin-top:8px;padding:3px 10px;border-radius:999px;background:#ffffff14;box-shadow:inset 0 0 0 1px #ffffff1f;font:12px ui-monospace,Menlo,Consolas,monospace;color:#c7d3ff;-webkit-user-select:text;cursor:text;-webkit-app-region:no-drag}
.tagline{position:relative;margin:12px 32px 0;text-align:center;font-size:13px;line-height:1.45;color:#9fb4ff}
.status{position:relative;min-height:17px;margin-top:16px;font-size:12px;color:#8fe3b0}
.actions{position:relative;display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin:10px 24px 0}
.links{margin-top:8px}
button{-webkit-app-region:no-drag;font:inherit;font-size:12.5px;color:#dbe4ff;background:#ffffff12;border:0;box-shadow:inset 0 0 0 1px #ffffff26;border-radius:8px;padding:6px 12px}
button:hover:not(:disabled){background:#ffffff24}
button.primary{background:#5b7cff;box-shadow:none;color:#fff}
button.primary:hover:not(:disabled){background:#6d8bff}
button:disabled{opacity:.6}
.footer{position:relative;margin-top:auto;padding:0 16px 16px;text-align:center;font-size:11px;line-height:1.6;color:#7d8cc4}
</style></head><body><div class="card">
<div class="glow"></div>
<div class="bubble" style="left:14%;width:8px;height:8px;animation-duration:9s"></div>
<div class="bubble" style="left:26%;width:5px;height:5px;animation-duration:7s;animation-delay:3s"></div>
<div class="bubble" style="left:78%;width:10px;height:10px;animation-duration:11s;animation-delay:1s"></div>
<div class="bubble" style="left:88%;width:6px;height:6px;animation-duration:8s;animation-delay:5s"></div>
<button class="close" title="${esc(o.t('Close'))}" onclick="act('close')">×</button>
<div class="octo"><svg xmlns="http://www.w3.org/2000/svg" viewBox="${OCTOPUS_VIEWBOX}">${OCTOPUS_INNER}</svg></div>
<h1>OctoCoder</h1>
<div class="version">${esc(o.t('Version {version}', { version: o.version }))}</div>
<div class="tagline">${esc(o.t('AI agents that work together, on your own model.'))}</div>
<div class="status" id="status">${esc(view.status)}</div>
<div class="actions">
  <button class="primary" id="update" ${view.action ? '' : 'disabled'} onclick="act(this.dataset.action)" data-action="${view.action ?? ''}">${esc(view.button)}</button>
</div>
${links ? `<div class="actions links">${links}</div>` : ''}
<div class="footer">© ${year} ${esc(o.author ?? 'OctoCoder')} · PNNCL 1.0<br>${esc(versions)}</div>
</div><script>
const act = (a) => a && window.open('octocoder:' + a)
const go = (url) => window.open(url)
addEventListener('keydown', (e) => e.key === 'Escape' && act('close'))
function setUpdate(v) {
  document.getElementById('status').textContent = v.status
  const b = document.getElementById('update')
  b.textContent = v.button
  b.dataset.action = v.action || ''
  b.disabled = !v.action
}
</script></body></html>`
}

let current: { win: BrowserWindow; options: AboutOptions } | null = null

/** Opens the About window, or brings the open one to the front. */
export function showAbout(options: AboutOptions): void {
  if (current && !current.win.isDestroyed()) {
    current.options = options
    current.win.show()
    current.win.focus()
    return
  }
  const win = new BrowserWindow({
    width: 380,
    height: 470,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: options.t('About {app}'),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  current = { win, options }
  win.webContents.setWindowOpenHandler(({ url }) => {
    const action = /^octocoder:(\w+)$/.exec(url)?.[1]
    if (action === 'close') win.close()
    else if (action === 'check' || action === 'download' || action === 'install') current?.options.onAction(action)
    else if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (current?.win === win) current = null
  })
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html(options)))
}

/** Keeps the open About window's update line and button current. */
export function refreshAbout(): void {
  if (!current || current.win.isDestroyed()) return
  const view = updateView(current.options)
  void current.win.webContents.executeJavaScript(`setUpdate(${JSON.stringify(view)})`).catch(() => undefined)
}
