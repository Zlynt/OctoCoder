// Renames the packages in dist/ so their file names carry the version exactly as package.json has it.
//
// electron-builder rewrites a version that is not plain semver: 2026.12.15.3 becomes 2026.12.1-5.3
// (semver.clean in loose mode). That rewritten version ends up in the file names of the .dmg, .exe,
// .deb, etc. This puts the real version back in the names. Used by CI before publishing a release;
// safe to run locally after any dist:* build.

const fs = require('node:fs')
const path = require('node:path')
const semver = require('semver')

const root = path.join(__dirname, '..')
const version = require(path.join(root, 'package.json')).version
const built = semver.clean(version, { loose: true })
const dist = path.join(root, 'dist')

if (!built || built === version || !fs.existsSync(dist)) {
  console.log('name-artifacts: nothing to rename')
  process.exit(0)
}

for (const name of fs.readdirSync(dist)) {
  const full = path.join(dist, name)
  if (!fs.statSync(full).isFile() || !name.includes(`-${built}-`)) continue
  const renamed = name.replace(`-${built}-`, `-${version}-`)
  fs.renameSync(full, path.join(dist, renamed))
  console.log(`name-artifacts: ${name} → ${renamed}`)
}
