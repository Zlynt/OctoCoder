// Renders build/icon.svg to build/icon.png (1024x1024) using an offscreen Electron window.
// Run with: npx electron scripts/render-icon.cjs
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const svg = fs.readFileSync(path.join(root, 'build', 'icon.svg'), 'utf8')
const html = `<html><body style="margin:0;background:transparent">${svg.replace('<svg ', '<svg style="display:block" ')}</body></html>`

app.disableHardwareAcceleration()
app.whenReady().then(() => {
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    transparent: true,
    frame: false,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true }
  })
  let done = false
  win.webContents.once('did-finish-load', async () => {
    // Give the SVG a moment to paint before capturing.
    await new Promise((r) => setTimeout(r, 500))
    const image = await win.webContents.capturePage()
    done = true
    fs.writeFileSync(path.join(root, 'build', 'icon.png'), image.resize({ width: 1024, height: 1024 }).toPNG())
    console.log('wrote build/icon.png', image.getSize())
    app.quit()
  })
  void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  setTimeout(() => {
    if (!done) {
      console.error('render timed out')
      app.exit(1)
    }
  }, 15000)
})
