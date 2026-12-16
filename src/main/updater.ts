// Automatic updates from the GitHub releases that CI publishes (see .github/workflows/build.yml).
//
// electron-updater is not used: Squirrel.Mac refuses updates to an ad-hoc signed app, and the
// version scheme (2026.12.15.3) is not semver, which electron-builder rewrites (2026.12.1-5.3)
// and electron-updater cannot compare. Instead this reads the latest release, compares versions
// segment by segment, downloads the package for this platform and installs it the way the app
// was installed:
//
//   macOS     the .app bundle is replaced by the one in the -mac.zip, after the app quits
//   Windows   the NSIS installer (-setup.exe) runs silently over the installed copy
//   AppImage  the .AppImage file is replaced
//   .deb      the package is installed with pkexec + dpkg (asks for the admin password)
//
// A copy that cannot update itself (the Windows .zip, a dev build, an app that cannot be written to)
// still checks, and offers the release page instead.

import { app, net } from 'electron'
import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'
import type { UpdateState } from '@shared/types'

const run = promisify(execFile)

const FIRST_CHECK_MS = 15_000
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000

type Method = 'mac' | 'nsis' | 'appimage' | 'deb' | 'manual'

interface Asset {
  name: string
  browser_download_url: string
  size: number
  /** "sha256:<hex>", set by GitHub on release assets. */
  digest?: string | null
}

interface Release {
  tag_name: string
  draft?: boolean
  html_url: string
  body?: string | null
  published_at?: string
  assets: Asset[]
}

interface Prepared {
  version: string
  /** The downloaded installer or package; for macOS the extracted .app bundle. */
  file: string
}

/** Compares dotted versions numerically: 2026.12.9.1 < 2026.12.16.1. A leading "v" is ignored. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.replace(/^v/i, '').split(/\D+/).filter(Boolean).map(Number)
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d) return Math.sign(d)
  }
  return 0
}

/** The version in package.json. Not app.getVersion(): on macOS that is the rewritten one from Info.plist. */
export const appVersion = (): string => readPackage().version ?? app.getVersion()

/** The project's web page (package.json "homepage"). */
export const appHomepage = (): string | undefined => readPackage().homepage

/** The author's name (package.json "author"). */
export const appAuthor = (): string | undefined => {
  const author = readPackage().author
  return typeof author === 'string' ? author.replace(/\s*[<(].*$/, '') : author?.name
}

function readPackage(): { version?: string; homepage?: string; author?: string | { name?: string } } {
  try {
    return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'))
  } catch {
    return {}
  }
}

function writable(target: string): boolean {
  try {
    fs.accessSync(target, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** The .app bundle this process runs from (macOS). */
const macBundle = () => path.resolve(process.execPath, '..', '..', '..')

function detectMethod(): Method {
  if (!app.isPackaged) return 'manual'
  if (process.platform === 'darwin') {
    const bundle = macBundle()
    // Run from the disk image, or moved by Gatekeeper to a random read-only location.
    if (!bundle.endsWith('.app') || bundle.startsWith('/Volumes/') || bundle.includes('/AppTranslocation/')) return 'manual'
    return writable(bundle) && writable(path.dirname(bundle)) ? 'mac' : 'manual'
  }
  if (process.platform === 'win32') {
    // Installed by the NSIS installer (the .zip has no uninstaller).
    return fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall OctoCoder.exe')) ? 'nsis' : 'manual'
  }
  if (process.platform === 'linux') {
    const appImage = process.env.APPIMAGE
    if (appImage && fs.existsSync(appImage)) return writable(path.dirname(appImage)) ? 'appimage' : 'manual'
    if (fs.existsSync('/var/lib/dpkg/info/octocoder.list') && fs.existsSync('/usr/bin/pkexec')) return 'deb'
  }
  return 'manual'
}

function pickAsset(method: Method, assets: Asset[]): Asset | undefined {
  const arch = process.arch
  const find = (suffix: string, archNames: string[]) =>
    assets.find((a) => a.name.endsWith(suffix) && archNames.some((n) => a.name.includes(`-${n}`)))
  switch (method) {
    case 'mac':
      return find('-mac.zip', [arch]) // OctoCoder-<version>-arm64-mac.zip
    case 'nsis':
      return find('-setup.exe', [arch]) // OctoCoder-<version>-x64-setup.exe
    case 'appimage':
      return find('.AppImage', arch === 'x64' ? ['x86_64', 'x64'] : arch === 'arm64' ? ['arm64', 'aarch64'] : [arch])
    case 'deb':
      return find('.deb', arch === 'x64' ? ['amd64'] : [arch])
    default:
      return undefined
  }
}

/** Waits for the app to exit, swaps the .app bundle (restoring the old one if that fails), optionally reopens it. */
const MAC_SWAP_SCRIPT = `
pid="$1"; old="$2"; new="$3"; relaunch="$4"
while kill -0 "$pid" 2>/dev/null; do sleep 0.3; done
backup="$old.update-backup"
rm -rf "$backup"
if mv "$old" "$backup"; then
  if mv "$new" "$old"; then rm -rf "$backup"; else mv "$backup" "$old"; fi
fi
[ "$relaunch" = 1 ] && open "$old"
`

export class Updater {
  private readonly method = detectMethod()
  private readonly currentVersion: string
  private readonly repo?: string
  private readonly staging = path.join(app.getPath('userData'), 'update')
  private state: UpdateState
  private release?: Release
  private asset?: Asset
  private prepared?: Prepared
  private busy?: Promise<void>
  private automatic = false
  private timer?: NodeJS.Timeout
  private relaunch = false
  private applied = false

  constructor(private readonly onChange: (state: UpdateState) => void) {
    const pkg = readPackage()
    this.currentVersion = appVersion()
    this.repo = /github\.com\/([^/]+\/[^/#?]+)/.exec(pkg.homepage ?? '')?.[1]?.replace(/\.git$/, '')
    this.state = { currentVersion: this.currentVersion, status: 'idle', canInstall: this.method !== 'manual' }
    // Leftovers from an earlier update (on Windows the installer may still be finishing).
    try {
      fs.rmSync(this.staging, { recursive: true, force: true })
    } catch {
      // removed next time
    }
  }

  snapshot(): UpdateState {
    return { ...this.state }
  }

  /** Automatic mode: check soon after start and every few hours, and download what is found. */
  setAutomatic(on: boolean): void {
    this.automatic = on && app.isPackaged
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.automatic) return
    const tick = (delay: number) => {
      this.timer = setTimeout(() => {
        void this.check().finally(() => this.automatic && tick(CHECK_EVERY_MS))
      }, delay)
    }
    tick(FIRST_CHECK_MS)
  }

  /** Looks for a newer release; in automatic mode a found update then starts downloading (not awaited). */
  check(): Promise<void> {
    const checked = this.exclusive(async () => {
      this.update({ status: 'checking', error: undefined })
      try {
        const release = await this.latestRelease()
        const version = release.tag_name.replace(/^v/i, '')
        this.update({ checkedAt: Date.now() })
        if (compareVersions(version, this.currentVersion) <= 0) {
          this.update({ status: 'up-to-date', latest: undefined })
          return
        }
        this.release = release
        this.asset = pickAsset(this.method, release.assets)
        this.update({
          latest: { version, url: release.html_url, notes: release.body ?? '', publishedAt: release.published_at },
          canInstall: !!this.asset
        })
        if (this.prepared?.version === version) return this.update({ status: 'ready' })
        this.update({ status: 'available' })
      } catch (err) {
        // A downloaded update stays installable when a later check fails.
        this.update({ status: this.prepared ? 'ready' : 'error', error: `Could not check for updates: ${(err as Error).message}` })
      }
    })
    return checked.then(() => {
      if (this.automatic && this.state.status === 'available' && this.asset) void this.download()
    })
  }

  /** Downloads the update found by check() and gets it ready to install. */
  download(): Promise<void> {
    return this.exclusive(async () => {
      const release = this.release
      const asset = this.asset
      const version = this.state.latest?.version
      // 'error': trying again after a failed download.
      if (!release || !asset || !version || (this.state.status !== 'available' && this.state.status !== 'error')) return
      this.update({ status: 'downloading', progress: 0, error: undefined })
      let file = ''
      this.prepared = undefined
      try {
        fs.rmSync(this.staging, { recursive: true, force: true })
        fs.mkdirSync(this.staging, { recursive: true })
        // An AppImage is downloaded next to the one it replaces, so the swap is a rename on one disk.
        file = this.method === 'appimage' ? `${process.env.APPIMAGE}.download` : path.join(this.staging, asset.name)
        await this.fetchTo(asset, file)
        this.prepared = { version, file: await this.unpack(file) }
        this.update({ status: 'ready', progress: undefined })
      } catch (err) {
        if (file) fs.rmSync(file, { force: true })
        this.update({ status: 'error', progress: undefined, error: `Could not download the update: ${(err as Error).message}` })
      }
    })
  }

  /** Installs the downloaded update and restarts the app. */
  async install(): Promise<void> {
    if (!this.prepared || this.state.status !== 'ready') return
    if (this.method === 'deb') return this.installDeb(this.prepared)
    this.relaunch = true
    this.update({ status: 'installing' })
    app.quit() // the swap happens in applyOnQuit(), once everything has shut down
  }

  /** Call from app "will-quit": a downloaded update is put in place as the app exits. */
  applyOnQuit(): void {
    const prepared = this.prepared
    if (!prepared || this.applied || this.method === 'deb') return
    this.applied = true
    try {
      if (this.method === 'mac') {
        detached('/bin/sh', ['-c', MAC_SWAP_SCRIPT, 'octocoder-update', String(process.pid), macBundle(), prepared.file, this.relaunch ? '1' : '0'])
      } else if (this.method === 'nsis') {
        // The installer closes this app if it is still running; --force-run starts the new version.
        detached(prepared.file, ['--updated', '/S', ...(this.relaunch ? ['--force-run'] : [])])
      } else if (this.method === 'appimage') {
        const appImage = process.env.APPIMAGE!
        fs.renameSync(prepared.file, appImage)
        if (this.relaunch) app.relaunch({ execPath: appImage, args: [] })
      }
    } catch (err) {
      console.error('Could not install the update:', (err as Error).message)
    }
  }

  private async installDeb(prepared: Prepared): Promise<void> {
    this.update({ status: 'installing', error: undefined })
    try {
      await run('/usr/bin/pkexec', ['/usr/bin/dpkg', '-i', prepared.file], { timeout: 10 * 60_000 })
    } catch (err) {
      const e = err as Error & { code?: number; stderr?: string }
      // 126: the password prompt was dismissed.
      const reason = e.code === 126 ? 'the password prompt was cancelled' : (e.stderr?.trim() || e.message)
      this.update({ status: 'ready', error: `Could not install the update: ${reason}` })
      return
    }
    this.prepared = undefined
    app.relaunch()
    app.quit()
  }

  private async latestRelease(): Promise<Release> {
    if (!this.repo) throw new Error('no GitHub repository in package.json "homepage"')
    // Not /releases/latest: that skips releases marked as pre-release. The newest version that is
    // not a draft wins.
    const res = await net.fetch(`https://api.github.com/repos/${this.repo}/releases?per_page=20`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `OctoCoder/${this.currentVersion}` }
    })
    if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`)
    const releases = ((await res.json()) as Release[]).filter((r) => !r.draft)
    if (!releases.length) throw new Error('no release has been published yet')
    return releases.reduce((best, r) => (compareVersions(r.tag_name, best.tag_name) > 0 ? r : best))
  }

  private async fetchTo(asset: Asset, file: string): Promise<void> {
    const res = await net.fetch(asset.browser_download_url, { headers: { 'User-Agent': `OctoCoder/${this.currentVersion}` } })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
    const total = asset.size || Number(res.headers.get('content-length')) || 0
    const hash = crypto.createHash('sha256')
    let received = 0
    let shown = 0
    const meter = new Transform({
      transform: (chunk: Buffer, _enc, done) => {
        hash.update(chunk)
        received += chunk.length
        const progress = total ? received / total : 0
        if (progress - shown >= 0.01) {
          shown = progress
          this.update({ progress })
        }
        done(null, chunk)
      }
    })
    await pipeline(Readable.fromWeb(res.body as WebReadableStream), meter, fs.createWriteStream(file))
    if (asset.size && received !== asset.size) throw new Error(`expected ${asset.size} bytes, received ${received}`)
    const expected = asset.digest?.startsWith('sha256:') ? asset.digest.slice('sha256:'.length) : undefined
    if (expected && hash.digest('hex') !== expected.toLowerCase()) throw new Error('the checksum does not match the release')
  }

  /** Makes the download installable; returns what applyOnQuit()/installDeb() use. */
  private async unpack(file: string): Promise<string> {
    if (this.method === 'appimage') {
      fs.chmodSync(file, 0o755)
      return file
    }
    if (this.method !== 'mac') return file
    const dir = path.join(this.staging, 'app')
    fs.mkdirSync(dir, { recursive: true })
    await run('/usr/bin/ditto', ['-x', '-k', file, dir])
    fs.rmSync(file, { force: true })
    const bundle = fs.readdirSync(dir).find((name) => name.endsWith('.app'))
    if (!bundle) throw new Error('the download holds no app')
    const appPath = path.join(dir, bundle)
    // A damaged or tampered bundle fails here, before it replaces the working app.
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath])
    // Signed with the OctoCoder certificate (scripts/sign-mac.cjs): the update must be signed by the
    // same certificate as this copy, so a release signed by anyone else is never installed.
    const requirement = await designatedRequirement(macBundle())
    if (requirement) {
      try {
        await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', `=${requirement}`, appPath])
      } catch {
        throw new Error('the update is not signed with the same certificate as this copy of OctoCoder')
      }
    }
    return appPath
  }

  /** Runs one check or download at a time; a call made meanwhile waits for it and then runs. */
  private exclusive(task: () => Promise<void>): Promise<void> {
    const next = (this.busy ?? Promise.resolve()).then(task)
    this.busy = next.catch(() => undefined)
    return next
  }

  private update(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch }
    this.onChange(this.snapshot())
  }
}

/**
 * The rule macOS identifies an app by, when it is signed with a certificate
 * ('identifier "com.octocoder.app" and certificate leaf = H"…"'). An ad hoc signed app has only an
 * implicit rule naming its own hash, which no other build can meet: then undefined, and the update
 * that first brings the certificate is accepted on the strength of the checks above.
 */
async function designatedRequirement(bundle: string): Promise<string | undefined> {
  try {
    const { stdout } = await run('/usr/bin/codesign', ['-d', '-r-', bundle])
    const requirement = /^designated => (.+)$/m.exec(stdout)?.[1]?.trim()
    return requirement && requirement.includes('certificate') ? requirement : undefined
  } catch {
    return undefined
  }
}

function detached(command: string, args: string[]): void {
  spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
}
