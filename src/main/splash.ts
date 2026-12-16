import { BrowserWindow } from 'electron'
import { CODE_ROWS, OCTOPUS_INNER, OCTOPUS_VIEWBOX } from '../shared/octopus'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const rows = CODE_ROWS.map((line, i) => {
  const text = esc(line + '   ·   ')
  const dir = i % 2 ? 'reverse' : 'normal'
  return `<div class="row" style="top:${14 + i * 44}px;animation-duration:${26 + i * 4}s;animation-direction:${dir};opacity:${0.18 + (i % 3) * 0.07}"><span>${text.repeat(3)}</span><span>${text.repeat(3)}</span></div>`
}).join('')

const HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-user-select:none}
.card{position:absolute;inset:0;border-radius:28px;overflow:hidden;background:linear-gradient(#243372,#0b1130);box-shadow:inset 0 0 0 1px #ffffff1f}
.glow{position:absolute;inset:0;background:radial-gradient(circle at 50% 46%,#5b7cffa0,transparent 58%)}
.row{position:absolute;left:0;display:flex;width:max-content;white-space:pre;font:13px ui-monospace,Menlo,Consolas,monospace;color:#9fb4ff;animation:scroll linear infinite}
@keyframes scroll{to{transform:translateX(-50%)}}
.octo{position:absolute;left:50%;top:50%;width:230px;height:250px;margin:-135px 0 0 -115px;animation:swim 2.6s ease-in-out infinite}
@keyframes swim{0%,100%{transform:translate(-16px,6px) rotate(-3deg)}25%{transform:translate(0,-8px) rotate(2deg)}50%{transform:translate(16px,6px) rotate(3deg)}75%{transform:translate(0,-8px) rotate(-2deg)}}
.octo svg{width:100%;height:100%;overflow:visible;filter:drop-shadow(0 14px 18px #0006)}
.title{position:absolute;bottom:22px;width:100%;text-align:center;color:#dbe4ff;font-size:15px;font-weight:600;letter-spacing:.14em;text-shadow:0 1px 8px #0b1130}
.fade{position:absolute;inset:0;background:linear-gradient(90deg,#0b113099,transparent 25%,transparent 75%,#0b113099)}
</style></head><body><div class="card"><div class="glow"></div>${rows}<div class="fade"></div>
<div class="octo"><svg xmlns="http://www.w3.org/2000/svg" viewBox="${OCTOPUS_VIEWBOX}">${OCTOPUS_INNER}</svg></div>
<div class="title">OCTOCODER</div></div></body></html>`

export interface Splash {
  /** Resolves once the splash has been visible for `ms`. */
  minElapsed: Promise<void>
  close(): void
}

/** A frameless, transparent window shown on its own while the app loads. */
export function showSplash(ms: number): Splash {
  const win = new BrowserWindow({
    width: 560,
    height: 340,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  const minElapsed = new Promise<void>((resolve) => {
    win.once('ready-to-show', () => {
      win.show()
      setTimeout(resolve, ms)
    })
    win.once('closed', resolve)
  })
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML))
  return { minElapsed, close: () => !win.isDestroyed() && win.close() }
}
