// Signs the macOS app with the OctoCoder signing certificate, so every build has the same identity.
//
// electron-builder signs the app ad hoc (identity '-' in electron-builder.yml): that proves nothing
// about who built it, and each build looks like a different app to macOS, so permissions (folder
// access) are lost on every update and the updater cannot tell a real update from another app.
// Signed with one certificate, every build gets the same designated requirement
// ("identifier com.octocoder.app and certificate leaf = <the certificate>"): macOS keeps the
// permissions, and the updater only installs an update signed the same way (src/main/updater.ts).
//
// The certificate is self-signed (see scripts/make-signing-cert.sh), so Gatekeeper still blocks a
// copy downloaded with a browser until "Open Anyway" in System Settings → Privacy & Security; only a
// notarized Apple Developer ID certificate avoids that.
//
// Runs as electron-builder's afterSign hook, after the ad hoc signing and before the .dmg and .zip
// are made. It does nothing unless MAC_SIGN_IDENTITY is set (CI sets it from the repository secrets),
// so local builds stay signed ad hoc. By hand: node scripts/sign-mac.cjs <app> <identity> [keychain]
//
//   MAC_SIGN_IDENTITY  the certificate's SHA-1 hash or its name
//   MAC_SIGN_KEYCHAIN  optional: the keychain that holds it

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const MACHO_MAGIC = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'])

function isMachO(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(4)
    return fs.readSync(fd, head, 0, 4, 0) === 4 && MACHO_MAGIC.has(head.toString('hex'))
  } finally {
    fs.closeSync(fd)
  }
}

/** Every Mach-O file and every nested bundle in the app (symlinks skipped). */
function collect(dir, found = { files: [], bundles: [] }) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      collect(full, found)
      if (/\.(app|framework)$/.test(entry.name)) found.bundles.push(full)
    } else if (entry.isFile() && isMachO(full)) {
      found.files.push(full)
    }
  }
  return found
}

const depth = (p) => p.split(path.sep).length

function sign(target, identity, keychain) {
  const args = ['--force', '--sign', identity, '--timestamp=none', '--preserve-metadata=entitlements']
  if (keychain) args.push('--keychain', keychain)
  execFileSync('/usr/bin/codesign', [...args, target], { stdio: ['ignore', 'ignore', 'inherit'] })
}

/**
 * Fails early, with what codesign can see, when it cannot use the identity: a bare "no identity
 * found" from codesign says nothing about why (keychain missing, locked, or not on the search list).
 */
function checkIdentity(identity, keychain) {
  const run = (args) => {
    try {
      return execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      return String(err.stdout || '') + String(err.stderr || err.message)
    }
  }
  const inKeychain = keychain ? run(['find-identity', '-p', 'codesigning', keychain]) : ''
  const searchable = run(['find-identity', '-p', 'codesigning'])
  if (searchable.includes(identity)) return
  const list = run(['list-keychains', '-d', 'user']).trim()
  if (inKeychain.includes(identity)) {
    // Recent macOS finds it through --keychain anyway; older releases (CI runners) report "no identity found".
    console.warn(
      `sign-mac: ${keychain} holds the identity but is not on the keychain search list; if codesign says ` +
        `"no identity found", add it with \`security list-keychains -d user -s\`. Search list:\n${list}`
    )
    return
  }
  console.error(`sign-mac: the identity ${identity} is in no keychain codesign can use.`)
  if (keychain) console.error(`sign-mac: ${fs.existsSync(keychain) ? 'checked' : 'missing:'} ${keychain}\n${inKeychain.trim()}`)
  console.error(`sign-mac: search list:\n${list}`)
  throw new Error(`Signing identity ${identity} is not available to codesign`)
}

/** Signs inside out: loose binaries, then nested bundles (deepest first), then the app itself. */
function signApp(app, identity, keychain) {
  checkIdentity(identity, keychain)
  const { files, bundles } = collect(app)
  // A binary that is a bundle's main executable is sealed by signing that bundle.
  const bundleExecutables = new Set()
  for (const bundle of [app, ...bundles]) {
    const macos = path.join(bundle, bundle.endsWith('.framework') ? '' : 'Contents/MacOS')
    for (const f of files) if (path.dirname(f) === macos) bundleExecutables.add(f)
  }
  const loose = files.filter((f) => !bundleExecutables.has(f)).sort((a, b) => depth(b) - depth(a))
  for (const f of loose) sign(f, identity, keychain)
  for (const b of [...bundles].sort((a, b) => depth(b) - depth(a))) sign(b, identity, keychain)
  sign(app, identity, keychain)
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' })
  const requirement = execFileSync('/usr/bin/codesign', ['-d', '-r-', app], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  console.log(`sign-mac: signed ${path.basename(app)} (${loose.length} binaries, ${bundles.length} bundles)`)
  console.log(`sign-mac: ${requirement.trim().split('\n').pop()}`)
}

module.exports = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return
  const identity = process.env.MAC_SIGN_IDENTITY
  if (!identity) {
    console.log('sign-mac: MAC_SIGN_IDENTITY is not set; the app stays signed ad hoc')
    return
  }
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  signApp(app, identity, process.env.MAC_SIGN_KEYCHAIN || undefined)
}

if (require.main === module) {
  const [app, identity, keychain] = process.argv.slice(2)
  if (!app || !identity) {
    console.error('usage: node scripts/sign-mac.cjs <app> <identity> [keychain]')
    process.exit(1)
  }
  signApp(path.resolve(app), identity, keychain)
}
