// Puts esbuild's native binary for another platform into node_modules, for packaging.
//
// The app compiles tool files with esbuild at runtime, so a packaged app needs the esbuild binary
// of the platform it runs on. `npm install` only fetches the one for the computer it runs on, so
// building for Windows or Linux from a Mac (or the other way round) would ship the wrong binary.
// This script downloads the matching @esbuild/<platform>-<arch> package, at the exact version of
// the installed esbuild, and unpacks it into node_modules/@esbuild. package.json and
// package-lock.json are not changed.
//
// Usage: node scripts/fetch-esbuild.cjs win32-x64 linux-x64 linux-arm64 ...

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.join(__dirname, '..')
const version = require(path.join(root, 'node_modules', 'esbuild', 'package.json')).version
const targets = process.argv.slice(2)
if (!targets.length) {
  console.error('usage: node scripts/fetch-esbuild.cjs <platform>-<arch> ...  (e.g. win32-x64 linux-x64)')
  process.exit(1)
}

for (const target of targets) {
  const dest = path.join(root, 'node_modules', '@esbuild', target)
  const pkgJson = path.join(dest, 'package.json')
  if (fs.existsSync(pkgJson) && JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version === version) {
    console.log(`fetch-esbuild: @esbuild/${target}@${version} already present`)
    continue
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octocoder-esbuild-'))
  try {
    // npm pack downloads the package tarball without installing it (or touching the lockfile).
    const out = execFileSync('npm', ['pack', `@esbuild/${target}@${version}`, '--silent', '--pack-destination', tmp], {
      cwd: tmp,
      encoding: 'utf8',
      shell: process.platform === 'win32' // npm is npm.cmd on Windows
    })
    const tarball = path.join(tmp, out.trim().split(/\r?\n/).pop())
    execFileSync('tar', ['-xzf', tarball, '-C', tmp])
    fs.rmSync(dest, { recursive: true, force: true })
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.cpSync(path.join(tmp, 'package'), dest, { recursive: true })
    const bin = path.join(dest, 'bin', 'esbuild')
    if (fs.existsSync(bin)) fs.chmodSync(bin, 0o755)
    console.log(`fetch-esbuild: added @esbuild/${target}@${version}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}
