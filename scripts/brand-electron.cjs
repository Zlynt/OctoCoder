// Development-only branding for macOS.
//
// In `npm run dev` the app runs inside node_modules/electron/dist/Electron.app, and macOS takes
// the menu-bar name, Dock tooltip and Cmd-Tab name from that bundle's Info.plist, which
// app.setName() cannot change. This script renames that dev copy of Electron to OctoCoder and
// gives it the app icon, then re-signs it ad hoc so macOS still runs it.
// Packaged builds get the name and icon from productName and build/icon.* instead.
//
// Runs automatically after `npm install` (postinstall); safe to run repeatedly.

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const NAME = 'OctoCoder'

if (process.platform !== 'darwin') process.exit(0)

const root = path.join(__dirname, '..')
const appDir = path.join(root, 'node_modules', 'electron', 'dist', 'Electron.app')
const plist = path.join(appDir, 'Contents', 'Info.plist')
const icon = path.join(root, 'build', 'icon.icns')

if (!fs.existsSync(plist)) {
  console.log('brand-electron: Electron.app not found, skipping')
  process.exit(0)
}

const read = (key) => {
  try {
    return execFileSync('plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

let changed = false
for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
  if (read(key) !== NAME) {
    execFileSync('plutil', ['-replace', key, '-string', NAME, plist])
    changed = true
  }
}

const iconFile = read('CFBundleIconFile') || 'electron.icns'
const target = path.join(appDir, 'Contents', 'Resources', iconFile.endsWith('.icns') ? iconFile : `${iconFile}.icns`)
if (fs.existsSync(icon) && (!fs.existsSync(target) || !fs.readFileSync(target).equals(fs.readFileSync(icon)))) {
  fs.copyFileSync(icon, target)
  changed = true
}

if (changed) {
  // Editing the bundle invalidates its ad-hoc signature; sign it again (ad hoc, local only).
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appDir], { stdio: 'ignore' })
  // Ask Finder/Dock/LaunchServices to pick up the new name and icon.
  fs.utimesSync(appDir, new Date(), new Date())
  const lsregister =
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
  try {
    execFileSync(lsregister, ['-f', appDir], { stdio: 'ignore' })
  } catch {
    // best effort
  }
  console.log(`brand-electron: dev Electron.app renamed to ${NAME} with the app icon`)
} else {
  console.log('brand-electron: already branded')
}
